(() => {
  // vault/news-ycombinator-c10-50955613/source/behavior.js
  function init() {
  }

  // vault/news-ycombinator-c10-50955613/widget-entry.js
  var TAG_NAME = "stratum-news-ycombinator-c10-50955613";
  var WIDGET_STYLES = '/* Extracted by Stratum staticExtractor via CDP (8 rules, 0 custom properties) */\n\n:host {\n  display: block;\n  box-sizing: border-box;\n  font-family: Verdana, Geneva, sans-serif;\n  font-size: 10pt;\n  color: #828282;\n}\n\n*, *::before, *::after {\n  box-sizing: border-box;\n}\n\n[data-stratum-shim="true"] {\n  display: contents;\n}\n\ntd {\n  font-family:Verdana, Geneva, sans-serif;\n  font-size:10pt;\n  color:#828282;\n}\n\n.title {\n  font-family:Verdana, Geneva, sans-serif;\n  font-size: 10pt;\n  color:#828282;\n  overflow:hidden;\n}\n\na:link {\n  color:#000000;\n  text-decoration:none;\n}\n\n.votearrow {\n  width:      10px;\n  height:     10px;\n  border:     0px;\n  margin:     3px 2px 6px;\n  background: url("https://news.ycombinator.com/triangle.svg"), linear-gradient(transparent, transparent) no-repeat;\n  background-size: 10px;\n}\n\n.title a {\n  word-break: break-word;\n}\n\n.comhead {\n  font-family:Verdana, Geneva, sans-serif;\n  font-size:  8pt;\n  color:#828282;\n}\n\n.comhead a:link, .subtext a:visited {\n  color:#828282;\n}\n\n.comhead a:hover {\n  text-decoration:underline;\n}\n';
  var WIDGET_MARKUP = `<tr class="athing submission" id="50955613"><td align="right" valign="top" class="title"><span class="rank">22.</span></td><td valign="top" class="votelinks"><center><a id="up_50955613" href="https://news.ycombinator.com/vote?id=50955613&amp;how=up&amp;goto=news"><div class="votearrow" title="upvote"></div></a></center></td><td class="title"><span class="titleline"><a href="https://weirdgloop.org/blog/i-think-city-wikis-could-make-the-internet-kinda-fun-again">City Wikis could make the internet kinda fun again</a><span class="sitebit comhead"> (<a href="https://news.ycombinator.com/from?site=weirdgloop.org"><span class="sitestr">weirdgloop.org</span></a>)</span></span></td></tr>

<tr class="athing submission" id="50971112"><td align="right" valign="top" class="title"><span class="rank">23.</span></td><td valign="top" class="votelinks"><center><a id="up_50971112" href="https://news.ycombinator.com/vote?id=50971112&amp;how=up&amp;goto=news"><div class="votearrow" title="upvote"></div></a></center></td><td class="title"><span class="titleline"><a href="https://lukasschwab.me/blog/gen/dont-pay-claude-api-rates.html">Don't pay Claude API rates</a><span class="sitebit comhead"> (<a href="https://news.ycombinator.com/from?site=lukasschwab.me"><span class="sitestr">lukasschwab.me</span></a>)</span></span></td></tr>

<tr class="athing submission" id="50974465"><td align="right" valign="top" class="title"><span class="rank">24.</span></td><td valign="top" class="votelinks"><center><a id="up_50974465" href="https://news.ycombinator.com/vote?id=50974465&amp;how=up&amp;goto=news"><div class="votearrow" title="upvote"></div></a></center></td><td class="title"><span class="titleline"><a href="https://publicseminar.org/2026/12/archives-in-the-age-of-ai/">Can Archives Remain Open in the Age of AI?</a><span class="sitebit comhead"> (<a href="https://news.ycombinator.com/from?site=publicseminar.org"><span class="sitestr">publicseminar.org</span></a>)</span></span></td></tr>

<tr class="athing submission" id="50965083"><td align="right" valign="top" class="title"><span class="rank">25.</span></td><td valign="top" class="votelinks"><center><a id="up_50965083" href="https://news.ycombinator.com/vote?id=50965083&amp;how=up&amp;goto=news"><div class="votearrow" title="upvote"></div></a></center></td><td class="title"><span class="titleline"><a href="https://twitter.com/mark_k/status/2134189805395120497">Anthropic is becoming one of the greatest threats to scientific freedom</a><span class="sitebit comhead"> (<a href="https://news.ycombinator.com/from?site=twitter.com/mark_k"><span class="sitestr">twitter.com/mark_k</span></a>)</span></span></td></tr>

<tr class="athing submission" id="50965782"><td align="right" valign="top" class="title"><span class="rank">26.</span></td><td valign="top" class="votelinks"><center><a id="up_50965782" href="https://news.ycombinator.com/vote?id=50965782&amp;how=up&amp;goto=news"><div class="votearrow" title="upvote"></div></a></center></td><td class="title"><span class="titleline"><a href="https://www.theregister.com/security/2026/12/18/1password-to-ditch-corporate-linux-devices-after-bogus-job-interview-led-to-breach/5317662">1Password to stop using Linux devices after fake job interview led to breach</a><span class="sitebit comhead"> (<a href="https://news.ycombinator.com/from?site=theregister.com"><span class="sitestr">theregister.com</span></a>)</span></span></td></tr>

<tr class="athing submission" id="50972864"><td align="right" valign="top" class="title"><span class="rank">27.</span></td><td valign="top" class="votelinks"><center><a id="up_50972864" href="https://news.ycombinator.com/vote?id=50972864&amp;how=up&amp;goto=news"><div class="votearrow" title="upvote"></div></a></center></td><td class="title"><span class="titleline"><a href="https://github.com/gianklug/esp-dect">Show HN: ESP-DECT, a DECT base station on a $5 ESP32-S3, no DECT chip</a><span class="sitebit comhead"> (<a href="https://news.ycombinator.com/from?site=github.com/gianklug"><span class="sitestr">github.com/gianklug</span></a>)</span></span></td></tr>
`;
  var StratumExtractedWidget = class extends HTMLElement {
    connectedCallback() {
      if (this.shadowRoot) return;
      const shadow = this.attachShadow({ mode: "open" });
      const styleEl = document.createElement("style");
      styleEl.textContent = WIDGET_STYLES;
      shadow.appendChild(styleEl);
      const template = document.createElement("template");
      template.innerHTML = WIDGET_MARKUP;
      shadow.appendChild(template.content.cloneNode(true));
      if (typeof init === "function") {
        init(shadow);
      }
    }
  };
  if (!customElements.get(TAG_NAME)) {
    customElements.define(TAG_NAME, StratumExtractedWidget);
  }
})();
