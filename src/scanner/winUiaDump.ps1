param(
    [switch]$ListWindows,
    [int]$ProcessId = 0,
    [string]$Title = '',
    [int]$MaxNodes = 2500,
    [int]$MaxDepth = 14
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)

Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -AssemblyName WindowsBase

function ConvertTo-SafeNumber {
    param([double]$Value)
    if ([double]::IsNaN($Value) -or [double]::IsInfinity($Value)) {
        return 0
    }
    return [math]::Round($Value, 2)
}

function Convert-Rect {
    param($Rect)
    try {
        if ($null -eq $Rect -or $Rect.IsEmpty) {
            return @{ x = 0; y = 0; w = 0; h = 0 }
        }
        $x = ConvertTo-SafeNumber $Rect.X
        $y = ConvertTo-SafeNumber $Rect.Y
        $w = ConvertTo-SafeNumber $Rect.Width
        $h = ConvertTo-SafeNumber $Rect.Height
        if ($w -lt 0) { $w = 0 }
        if ($h -lt 0) { $h = 0 }
        return @{ x = $x; y = $y; w = $w; h = $h }
    }
    catch {
        return @{ x = 0; y = 0; w = 0; h = 0 }
    }
}

function Get-ElementBounds {
    param($Element)
    $b = @{ x = 0; y = 0; w = 0; h = 0 }
    try {
        $b = Convert-Rect $Element.Cached.BoundingRectangle
    }
    catch {}
    if ($b.w -le 0 -or $b.h -le 0) {
        try {
            $b = Convert-Rect $Element.Current.BoundingRectangle
        }
        catch {}
    }
    return $b
}

function Test-RectIntersects {
    param($A, $B)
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

function Get-SupportedPatternNames {
    param($Element)
    $names = New-Object System.Collections.Generic.List[string]
    try {
        $patterns = $Element.GetSupportedPatterns()
        foreach ($pat in $patterns) {
            if ($null -eq $pat -or [string]::IsNullOrWhiteSpace($pat.ProgrammaticName)) { continue }
            $pName = [string]$pat.ProgrammaticName
            $pName = $pName -replace 'PatternIdentifiers\.Pattern$', ''
            $pName = $pName -replace 'Pattern$', ''
            if ($pName -and -not $names.Contains($pName)) {
                $names.Add($pName)
            }
        }
    }
    catch {
        # Element may have become unavailable or deny pattern inspection
    }
    return $names.ToArray()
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

$cacheRequest = New-Object System.Windows.Automation.CacheRequest
$cacheRequest.TreeScope = [System.Windows.Automation.TreeScope]::Element
$cacheRequest.Add([System.Windows.Automation.AutomationElement]::ControlTypeProperty) | Out-Null
$cacheRequest.Add([System.Windows.Automation.AutomationElement]::NameProperty) | Out-Null
$cacheRequest.Add([System.Windows.Automation.AutomationElement]::AutomationIdProperty) | Out-Null
$cacheRequest.Add([System.Windows.Automation.AutomationElement]::ClassNameProperty) | Out-Null
$cacheRequest.Add([System.Windows.Automation.AutomationElement]::BoundingRectangleProperty) | Out-Null
$cacheRequest.Add([System.Windows.Automation.AutomationElement]::IsOffscreenProperty) | Out-Null
$cacheRequest.Add([System.Windows.Automation.AutomationElement]::IsEnabledProperty) | Out-Null
$cacheRequest.Add([System.Windows.Automation.AutomationElement]::FrameworkIdProperty) | Out-Null

$walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
$cachedRoot = $targetEl.GetUpdatedCache($cacheRequest)

$targetPid = 0
$targetTitle = ''
$targetHandle = 0
$isMinimized = $false
$warning = $null

try { $targetPid = [int]$cachedRoot.Current.ProcessId } catch {}
try { $targetTitle = ([string]$cachedRoot.Cached.Name).Trim() } catch {}
try { $targetHandle = [int]$cachedRoot.Current.NativeWindowHandle } catch {}

$winBounds = Get-ElementBounds -Element $cachedRoot

try {
    $wp = $targetEl.GetCurrentPattern([System.Windows.Automation.WindowPattern]::Pattern)
    if ($wp -and ([string]$wp.Current.WindowVisualState) -eq 'Minimized') {
        $isMinimized = $true
    }
}
catch {}

if ($isMinimized -or $winBounds.w -le 0 -or $winBounds.h -le 0) {
    $warning = 'Window is minimized; restore it to capture spatial layout'
    [Console]::Error.WriteLine("[winUiaDump] Warning: $warning")
}

$targetProcName = Get-ProcessNameSafe -TargetPid $targetPid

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
    $frameworkId = ''
    $isOffscreen = $false
    $isEnabled = $true
    $bounds = @{ x = 0; y = 0; w = 0; h = 0 }

    try { $controlType = Get-ControlTypeShortName $el.Cached.ControlType } catch {}
    try { if ($el.Cached.Name) { $name = ([string]$el.Cached.Name).Trim() } } catch {}
    try { if ($el.Cached.AutomationId) { $automationId = ([string]$el.Cached.AutomationId).Trim() } } catch {}
    try { if ($el.Cached.ClassName) { $className = ([string]$el.Cached.ClassName).Trim() } } catch {}
    try { if ($el.Cached.FrameworkId) { $frameworkId = ([string]$el.Cached.FrameworkId).Trim() } } catch {}
    try { $isOffscreen = [bool]$el.Cached.IsOffscreen } catch {}
    try { $isEnabled = [bool]$el.Cached.IsEnabled } catch {}
    $bounds = Get-ElementBounds -Element $el

    # Mark visible whenever positive area and not genuinely outside the window bounds
    $hasPositiveBounds = ($bounds.w -gt 0 -and $bounds.h -gt 0)
    $insideWindow = if ($winBounds.w -gt 0 -and $winBounds.h -gt 0) {
        Test-RectIntersects -A $bounds -B $winBounds
    } else {
        $true
    }
    $isVisible = $hasPositiveBounds -and $insideWindow -and (-not $isMinimized)
    if (-not $hasPositiveBounds) {
        $isOffscreen = $true
    } elseif ($insideWindow -and (-not $isMinimized)) {
        $isOffscreen = $false
    }

    $patterns = @(Get-SupportedPatternNames -Element $el)
    $nodeIndex = $nodes.Count

    $nodes.Add([ordered]@{
            id           = "node-$($nodeIndex + 1)"
            parentIndex  = $parentIndex
            depth        = $depth
            controlType  = $controlType
            name         = $name
            automationId = $automationId
            className    = $className
            frameworkId  = $frameworkId
            isOffscreen  = $isOffscreen
            isVisible    = $isVisible
            isEnabled    = $isEnabled
            bounds       = $bounds
            patterns     = $patterns
        })

    if ($depth -lt $MaxDepth -and $nodes.Count -lt $MaxNodes) {
        try {
            $child = $walker.GetFirstChild($el, $cacheRequest)
            while ($null -ne $child) {
                $queue.Enqueue(@{ element = $child; parentIndex = $nodeIndex; depth = $depth + 1 })
                try {
                    $child = $walker.GetNextSibling($child, $cacheRequest)
                }
                catch {
                    $child = $null
                }
            }
        }
        catch {
            # Ignore unreadable subtrees
        }
    }
}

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
