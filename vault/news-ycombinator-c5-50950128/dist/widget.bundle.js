(() => {
  // vault/news-ycombinator-c5-50950128/source/behavior.js
  function init(shadowRoot) {
    const state = {};
    function qs(selector) {
      return shadowRoot.querySelector(selector);
    }
    function render() {
      const total = 0;
    }
    render();
  }

  // vault/news-ycombinator-c5-50950128/widget-entry.js
  var TAG_NAME = "stratum-news-ycombinator-c5-50950128";
  var WIDGET_STYLES = '/* Extracted by Stratum staticExtractor via CDP (8 rules, 0 custom properties) */\n\n:host {\n  display: block;\n  box-sizing: border-box;\n  font-family: Verdana, Geneva, sans-serif;\n  font-size: 10pt;\n  color: #828282;\n}\n\n*, *::before, *::after {\n  box-sizing: border-box;\n}\n\n[data-stratum-shim="true"] {\n  display: contents;\n}\n\ntd {\n  font-family:Verdana, Geneva, sans-serif;\n  font-size:10pt;\n  color:#828282;\n}\n\n.title {\n  font-family:Verdana, Geneva, sans-serif;\n  font-size: 10pt;\n  color:#828282;\n  overflow:hidden;\n}\n\na:link {\n  color:#000000;\n  text-decoration:none;\n}\n\n.votearrow {\n  width:      10px;\n  height:     10px;\n  border:     0px;\n  margin:     3px 2px 6px;\n  background: url("https://news.ycombinator.com/triangle.svg"), linear-gradient(transparent, transparent) no-repeat;\n  background-size: 10px;\n}\n\n.title a {\n  word-break: break-word;\n}\n\n.comhead {\n  font-family:Verdana, Geneva, sans-serif;\n  font-size:  8pt;\n  color:#828282;\n}\n\n.comhead a:link, .subtext a:visited {\n  color:#828282;\n}\n\n.comhead a:hover {\n  text-decoration:underline;\n}\n';
  var WIDGET_MARKUP = '<tr class="athing submission" id="50950128"><td align="right" valign="top" class="title"><span class="rank">9.</span></td><td valign="top" class="votelinks"><center><a id="up_50950128" href="vote?id=50950128&amp;how=up&amp;goto=news"><div class="votearrow" title="upvote"></div></a></center></td><td class="title"><span class="titleline"><a href="https://en.wikipedia.org/wiki/Great_Stalacpipe_Organ">Great Stalacpipe Organ</a><span class="sitebit comhead"> (<a href="from?site=wikipedia.org"><span class="sitestr">wikipedia.org</span></a>)</span></span></td></tr>';
  var StratumReplicatedWidget = class extends HTMLElement {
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
    customElements.define(TAG_NAME, StratumReplicatedWidget);
  }
})();
