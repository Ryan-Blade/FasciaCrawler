param(
    [switch]$ListWindows,
    [int]$ProcessId = 0,
    [string]$Title = '',
    [int]$MaxNodes = 800,
    [int]$MaxDepth = 12
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)

Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -AssemblyName WindowsBase

function Convert-Rect {
    param($Rect)
    try {
        if ($null -eq $Rect -or $Rect.IsEmpty) {
            return $null
        }
        $rx = [double]$Rect.X
        $ry = [double]$Rect.Y
        $rw = [double]$Rect.Width
        $rh = [double]$Rect.Height
        if (
            [double]::IsNaN($rx) -or [double]::IsInfinity($rx) -or
            [double]::IsNaN($ry) -or [double]::IsInfinity($ry) -or
            [double]::IsNaN($rw) -or [double]::IsInfinity($rw) -or
            [double]::IsNaN($rh) -or [double]::IsInfinity($rh)
        ) {
            return $null
        }
        if ($rw -lt 0) { $rw = 0 }
        if ($rh -lt 0) { $rh = 0 }
        return [ordered]@{
            x = [math]::Round($rx, 2)
            y = [math]::Round($ry, 2)
            w = [math]::Round($rw, 2)
            h = [math]::Round($rh, 2)
        }
    }
    catch {
        return $null
    }
}

function Test-RectIntersects {
    param($A, $B)
    if ($null -eq $A -or $null -eq $B) { return $false }
    if ($A.w -le 0 -or $A.h -le 0 -or $B.w -le 0 -or $B.h -le 0) { return $false }
    if (($A.x + $A.w) -le $B.x -or ($B.x + $B.w) -le $A.x) { return $false }
    if (($A.y + $A.h) -le $B.y -or ($B.y + $B.h) -le $A.y) { return $false }
    return $true
}

function Get-ProcessNameSafe {
    param([int]$TargetPid)
    try {
        if ($TargetPid -le 0) { return 'unknown' }
        $proc = Get-Process -Id $TargetPid -ErrorAction Stop
        if ($proc -and $proc.ProcessName) { return [string]$proc.ProcessName }
    }
    catch {
        # Process exited or access restricted
    }
    return 'unknown'
}

function Get-ControlTypeShortName {
    param($ControlType)
    try {
        if ($null -eq $ControlType -or [string]::IsNullOrWhiteSpace($ControlType.ProgrammaticName)) {
            return 'Custom'
        }
        $raw = [string]$ControlType.ProgrammaticName
        if ($raw.StartsWith('ControlType.')) {
            return $raw.Substring(12)
        }
        return $raw
    }
    catch {
        return 'Custom'
    }
}

function Write-JsonStdout {
    param($Data, [switch]$AsArray)
    if ($AsArray) {
        $json = ConvertTo-Json -InputObject @($Data) -Compress -Depth 10
    }
    else {
        $json = ConvertTo-Json -InputObject $Data -Compress -Depth 12
    }
    [Console]::Out.WriteLine($json)
}

$sw = [System.Diagnostics.Stopwatch]::StartNew()
$root = [System.Windows.Automation.AutomationElement]::RootElement
$topChildren = $root.FindAll(
    [System.Windows.Automation.TreeScope]::Children,
    [System.Windows.Automation.Condition]::TrueCondition
)

if ($ListWindows) {
    $windows = New-Object System.Collections.Generic.List[object]
    $seenHandles = New-Object System.Collections.Generic.HashSet[int]

    for ($i = 0; $i -lt $topChildren.Count; $i++) {
        $el = $topChildren.Item($i)
        try {
            $name = [string]$el.Current.Name
            if ([string]::IsNullOrWhiteSpace($name)) { continue }
            if ($el.Current.IsOffscreen) { continue }
            $handle = [int]$el.Current.NativeWindowHandle
            if ($handle -ne 0 -and -not $seenHandles.Add($handle)) { continue }
            $winPid = [int]$el.Current.ProcessId
            if ($winPid -le 0) { continue }
            $procName = Get-ProcessNameSafe -TargetPid $winPid
            $windows.Add([ordered]@{
                    pid         = $winPid
                    processName = $procName
                    title       = $name.Trim()
                    handle      = $handle
                })
        }
        catch {
            continue
        }
    }

    $sorted = @($windows | Sort-Object processName, title)
    Write-JsonStdout -Data $sorted -AsArray
    exit 0
}

if ($ProcessId -le 0 -and [string]::IsNullOrWhiteSpace($Title)) {
    [Console]::Error.WriteLine('Specify -ListWindows, -ProcessId <int>, or -Title <string>.')
    exit 1
}

$targetEl = $null
$titleNeedle = if ($Title) { $Title.Trim().ToLowerInvariant() } else { '' }

for ($i = 0; $i -lt $topChildren.Count; $i++) {
    $el = $topChildren.Item($i)
    try {
        $elPid = [int]$el.Current.ProcessId
        $elName = [string]$el.Current.Name
        if ($ProcessId -gt 0 -and $elPid -eq $ProcessId -and -not [string]::IsNullOrWhiteSpace($elName)) {
            $targetEl = $el
            break
        }
        if ($ProcessId -le 0 -and $titleNeedle -ne '' -and $elName.ToLowerInvariant().Contains($titleNeedle)) {
            $targetEl = $el
            break
        }
    }
    catch {
        continue
    }
}

# Fallback: match PID even if window title is blank
if ($null -eq $targetEl -and $ProcessId -gt 0) {
    for ($i = 0; $i -lt $topChildren.Count; $i++) {
        $el = $topChildren.Item($i)
        try {
            if ([int]$el.Current.ProcessId -eq $ProcessId) {
                $targetEl = $el
                break
            }
        }
        catch {
            continue
        }
    }
}

if ($null -eq $targetEl) {
    [Console]::Error.WriteLine("Target window not found (pid=$ProcessId, title='$Title').")
    exit 2
}

# Read top-level window metadata once before activating the cached-only subtree request
$targetPid = 0
$targetHandle = 0
$isMinimized = $false
$warning = $null
$liveWinBounds = $null

try { $targetPid = [int]$targetEl.Current.ProcessId } catch {}
try { $targetHandle = [int]$targetEl.Current.NativeWindowHandle } catch {}
try { $liveWinBounds = Convert-Rect $targetEl.Current.BoundingRectangle } catch {}
try {
    $wp = $targetEl.GetCurrentPattern([System.Windows.Automation.WindowPattern]::Pattern)
    if ($wp -and ([string]$wp.Current.WindowVisualState) -eq 'Minimized') {
        $isMinimized = $true
    }
}
catch {}

# Configure bulk CacheRequest: Subtree scope, ControlView filter, AutomationElementMode = None
# (eliminates per-node COM IPC roundtrips; all node reads come strictly from Cached.* in memory).
$cacheRequest = New-Object System.Windows.Automation.CacheRequest
$cacheRequest.TreeScope = [System.Windows.Automation.TreeScope]::Element -bor [System.Windows.Automation.TreeScope]::Subtree
$cacheRequest.TreeFilter = [System.Windows.Automation.Automation]::ControlViewCondition
$cacheRequest.AutomationElementMode = [System.Windows.Automation.AutomationElementMode]::None
$cacheRequest.Add([System.Windows.Automation.AutomationElement]::NameProperty) | Out-Null
$cacheRequest.Add([System.Windows.Automation.AutomationElement]::ControlTypeProperty) | Out-Null
$cacheRequest.Add([System.Windows.Automation.AutomationElement]::AutomationIdProperty) | Out-Null
$cacheRequest.Add([System.Windows.Automation.AutomationElement]::ClassNameProperty) | Out-Null
$cacheRequest.Add([System.Windows.Automation.AutomationElement]::BoundingRectangleProperty) | Out-Null
$cacheRequest.Add([System.Windows.Automation.AutomationElement]::IsOffscreenProperty) | Out-Null

$cachedRoot = $null
$cacheScope = $cacheRequest.Activate()
try {
    $cachedRoot = $targetEl.FindFirst(
        [System.Windows.Automation.TreeScope]::Element,
        [System.Windows.Automation.Condition]::TrueCondition
    )
}
finally {
    if ($null -ne $cacheScope) {
        $cacheScope.Dispose()
    }
}

if ($null -eq $cachedRoot) {
    [Console]::Error.WriteLine("Failed to fetch cached UIA root for pid=$ProcessId.")
    exit 3
}

$targetTitle = ''
try { $targetTitle = ([string]$cachedRoot.Cached.Name).Trim() } catch {}
$winBounds = $liveWinBounds
if ($null -eq $winBounds) {
    try { $winBounds = Convert-Rect $cachedRoot.Cached.BoundingRectangle } catch {}
}

$hasValidWinBounds = ($null -ne $winBounds -and $winBounds.w -gt 0 -and $winBounds.h -gt 0)
if ($isMinimized -or (-not $hasValidWinBounds)) {
    $warning = 'Window is minimized; restore it to capture spatial layout'
    [Console]::Error.WriteLine("[winUiaDump] Warning: $warning")
}

$targetProcName = Get-ProcessNameSafe -TargetPid $targetPid

# Walk CachedChildren / Cached.* strictly in memory with MaxDepth (default 12) and MaxNodes (default 800)
$nodes = New-Object System.Collections.Generic.List[object]
$queue = New-Object System.Collections.Generic.Queue[object]
$queue.Enqueue(@{ element = $cachedRoot; parentIndex = -1; depth = 0 })

$totalSeen = 0
$truncated = $false

while ($queue.Count -gt 0) {
    $entry = $queue.Dequeue()
    $el = $entry.element
    $parentIndex = [int]$entry.parentIndex
    $depth = [int]$entry.depth
    $totalSeen++

    if ($nodes.Count -ge $MaxNodes) {
        $truncated = $true
        continue
    }

    $controlType = 'Custom'
    $name = ''
    $automationId = ''
    $className = ''
    $isOffscreen = $false
    $bounds = $null

    try { $controlType = Get-ControlTypeShortName $el.Cached.ControlType } catch {}
    try { if ($el.Cached.Name) { $name = ([string]$el.Cached.Name).Trim() } } catch {}
    try { if ($el.Cached.AutomationId) { $automationId = ([string]$el.Cached.AutomationId).Trim() } } catch {}
    try { if ($el.Cached.ClassName) { $className = ([string]$el.Cached.ClassName).Trim() } } catch {}
    try { $isOffscreen = [bool]$el.Cached.IsOffscreen } catch {}
    try { $bounds = Convert-Rect $el.Cached.BoundingRectangle } catch { $bounds = $null }

    $hasPositiveBounds = ($null -ne $bounds -and $bounds.w -gt 0 -and $bounds.h -gt 0)
    $insideWindow = if ($hasValidWinBounds) {
        Test-RectIntersects -A $bounds -B $winBounds
    } else {
        $hasPositiveBounds
    }
    $isVisible = $hasPositiveBounds -and $insideWindow -and (-not $isMinimized)
    if (-not $hasPositiveBounds) {
        $isOffscreen = $true
    } elseif ($insideWindow -and (-not $isMinimized)) {
        $isOffscreen = $false
    }

    $nodeIndex = $nodes.Count

    $nodes.Add([ordered]@{
            id           = "node-$($nodeIndex + 1)"
            parentIndex  = $parentIndex
            depth        = $depth
            controlType  = $controlType
            name         = $name
            automationId = $automationId
            className    = $className
            frameworkId  = ''
            isOffscreen  = $isOffscreen
            isVisible    = $isVisible
            isEnabled    = $true
            bounds       = $bounds
            patterns     = @()
        })

    if ($depth -lt $MaxDepth -and $nodes.Count -lt $MaxNodes) {
        try {
            $children = $el.CachedChildren
            if ($null -ne $children) {
                $childCount = $children.Count
                for ($ci = 0; $ci -lt $childCount; $ci++) {
                    if (($nodes.Count + $queue.Count) -ge ($MaxNodes * 2)) {
                        $truncated = $true
                        break
                    }
                    $queue.Enqueue(@{ element = $children.Item($ci); parentIndex = $nodeIndex; depth = $depth + 1 })
                }
            }
        }
        catch {
            # Ignore unreadable cached child collections
        }
    }
    elseif ($depth -ge $MaxDepth) {
        try {
            $children = $el.CachedChildren
            if ($null -ne $children -and $children.Count -gt 0) {
                $truncated = $true
            }
        }
        catch {}
    }
}

$sw.Stop()
[Console]::Error.WriteLine("[winUiaDump] nodes=$($nodes.Count) seen=$totalSeen truncated=$truncated maxNodes=$MaxNodes maxDepth=$MaxDepth time=$($sw.ElapsedMilliseconds)ms")

$payload = [ordered]@{
    pid          = $targetPid
    processName  = $targetProcName
    title        = $targetTitle
    handle       = $targetHandle
    windowBounds = $winBounds
    isMinimized  = $isMinimized
    warning      = $warning
    totalSeen    = $totalSeen
    truncated    = $truncated
    nodes        = $nodes.ToArray()
}

Write-JsonStdout -Data $payload
exit 0
