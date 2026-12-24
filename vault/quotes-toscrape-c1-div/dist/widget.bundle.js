(() => {
  // vault/quotes-toscrape-c1-div/source/behavior.js
  function init() {
  }

  // vault/quotes-toscrape-c1-div/widget-entry.js
  var TAG_NAME = "stratum-quotes-toscrape-c1-div";
  var WIDGET_STYLES = '/* Extracted by Stratum staticExtractor via CDP (39 rules, 0 custom properties) */\n\n:host {\n  display: block;\n  box-sizing: border-box;\n  font-family: Georgia,"Times New Roman",Times,serif;\n  font-size: 16px;\n  line-height: 1.42857143;\n  color: #333333;\n}\n\n*, *::before, *::after {\n  box-sizing: border-box;\n}\n\n[data-stratum-shim="true"] {\n  display: contents;\n}\n\n* {\n  -webkit-box-sizing:border-box;\n  -moz-box-sizing:border-box;\n  box-sizing:border-box;\n}\n\n.row {\n  margin-left:-15px;\n  margin-right:-15px;\n}\n\n::before, ::after {\n  -webkit-box-sizing:border-box;\n  -moz-box-sizing:border-box;\n  box-sizing:border-box;\n}\n\n.clearfix::before, .clearfix::after, .dl-horizontal dd::before, .dl-horizontal dd::after, .container::before, .container::after, .container-fluid::before, .container-fluid::after, .row::before, .row::after, .form-horizontal .form-group::before, .form-horizontal .form-group::after, .btn-toolbar::before, .btn-toolbar::after, .btn-group-vertical > .btn-group::before, .btn-group-vertical > .btn-group::after, .nav::before, .nav::after, .navbar::before, .navbar::after, .navbar-header::before, .navbar-header::after, .navbar-collapse::before, .navbar-collapse::after, .pager::before, .pager::after, .panel-body::before, .panel-body::after, .modal-footer::before, .modal-footer::after {\n  content:" ";\n  display:table;\n}\n\n.clearfix::after, .dl-horizontal dd::after, .container::after, .container-fluid::after, .row::after, .form-horizontal .form-group::after, .btn-toolbar::after, .btn-group-vertical > .btn-group::after, .nav::after, .navbar::after, .navbar-header::after, .navbar-collapse::after, .pager::after, .panel-body::after, .modal-footer::after {\n  clear:both;\n}\n\n.col-xs-1, .col-sm-1, .col-md-1, .col-lg-1, .col-xs-2, .col-sm-2, .col-md-2, .col-lg-2, .col-xs-3, .col-sm-3, .col-md-3, .col-lg-3, .col-xs-4, .col-sm-4, .col-md-4, .col-lg-4, .col-xs-5, .col-sm-5, .col-md-5, .col-lg-5, .col-xs-6, .col-sm-6, .col-md-6, .col-lg-6, .col-xs-7, .col-sm-7, .col-md-7, .col-lg-7, .col-xs-8, .col-sm-8, .col-md-8, .col-lg-8, .col-xs-9, .col-sm-9, .col-md-9, .col-lg-9, .col-xs-10, .col-sm-10, .col-md-10, .col-lg-10, .col-xs-11, .col-sm-11, .col-md-11, .col-lg-11, .col-xs-12, .col-sm-12, .col-md-12, .col-lg-12 {\n  position:relative;\n  min-height:1px;\n  padding-left:15px;\n  padding-right:15px;\n}\n\n@media (min-width: 992px) {\n  .col-md-1, .col-md-2, .col-md-3, .col-md-4, .col-md-5, .col-md-6, .col-md-7, .col-md-8, .col-md-9, .col-md-10, .col-md-11, .col-md-12 {\n    float:left;\n  }\n}\n\n@media (min-width: 992px) {\n  .col-md-4 {\n    width:33.33333333%;\n  }\n}\n\n.tags-box {\n  text-align: right;\n}\n\nh1, h2, h3, h4, h5, h6, .h1, .h2, .h3, .h4, .h5, .h6 {\n  font-family:"Raleway","Helvetica Neue",Helvetica,Arial,sans-serif;\n  font-weight:bold;\n  line-height:1.1;\n  color:inherit;\n}\n\nh1, .h1, h2, .h2, h3, .h3 {\n  margin-top:22px;\n  margin-bottom:11px;\n}\n\nh2, .h2 {\n  font-size:34px;\n}\n\n.tags-box h2 {\n  margin-top: 0px;\n}\n\n.tag-item {\n  display: block;\n  margin: 4px;\n}\n\na {\n  background-color:transparent;\n}\n\na {\n  color:#4582ec;\n  text-decoration:none;\n}\n\n.tag {\n  padding: 2px 5px;\n  border-radius: 5px;\n  color: white;\n  font-size: small;\n  background-color: #7CA3E6;\n}\n\na:active, a:hover {\n  outline:0;\n}\n\na:hover, a:focus {\n  color:#134fb8;\n  text-decoration:underline;\n}\n\na.tag:hover {\n  text-decoration: none;\n}\n\na:focus {\n  outline:thin dotted;\n  outline:5px auto -webkit-focus-ring-color;\n  outline-offset:-2px;\n}\n\n@media (min-width: 992px) {\n  .col-md-8 {\n    width:66.66666667%;\n  }\n}\n\n.quote {\n  padding: 10px;\n  margin-bottom: 30px;\n  border: 1px solid #333333;\n  border-radius: 5px;\n  box-shadow: 2px 2px 3px #333333;\n}\n\n.quote span.text {\n  display: block;\n  margin-bottom: 5px;\n  font-size: large;\n  font-style: italic;\n}\n\nsmall {\n  font-size:80%;\n}\n\nsmall, .small {\n  font-size:87%;\n}\n\n.quote small.author {\n  font-weight: bold;\n  color: #3677E8;\n}\n\n.quote .tags {\n  margin-top: 10px;\n}\n\narticle, aside, details, figcaption, figure, footer, header, hgroup, main, menu, nav, section, summary {\n  display:block;\n}\n\nul, ol {\n  margin-top:0;\n  margin-bottom:11px;\n}\n\n.pager {\n  padding-left:0;\n  margin:22px 0;\n  list-style:none;\n  text-align:center;\n}\n\n.pager {\n  font-family:"Raleway","Helvetica Neue",Helvetica,Arial,sans-serif;\n}\n\nul.pager {\n  margin-bottom: 100px;\n}\n\n.pager li {\n  display:inline;\n}\n\n.pager a {\n  color:#333333;\n}\n\n.pager li > a, .pager li > span {\n  display:inline-block;\n  padding:5px 14px;\n  background-color:#ffffff;\n  border:1px solid #dddddd;\n  border-radius:15px;\n}\n\n.pager .next > a, .pager .next > span {\n  float:right;\n}\n\n.pager a:hover {\n  border-color:transparent;\n  color:#fff;\n}\n\n.pager li > a:hover, .pager li > a:focus {\n  text-decoration:none;\n  background-color:#4582ec;\n}\n';
  var WIDGET_MARKUP = `<div class="row">
    <div class="col-md-8">

    <div class="quote" itemscope="" itemtype="http://schema.org/CreativeWork">
        <span class="text" itemprop="text">\u201CThe world as we have created it is a process of our thinking. It cannot be changed without changing our thinking.\u201D</span>
        <span>by <small class="author" itemprop="author">Albert Einstein</small>
        <a href="https://quotes.toscrape.com/author/Albert-Einstein">(about)</a>
        </span>
        <div class="tags">
            Tags:
            <meta class="keywords" itemprop="keywords" content="change,deep-thoughts,thinking,world"> 
            
            <a class="tag" href="https://quotes.toscrape.com/tag/change/page/1/">change</a>
            
            <a class="tag" href="https://quotes.toscrape.com/tag/deep-thoughts/page/1/">deep-thoughts</a>
            
            <a class="tag" href="https://quotes.toscrape.com/tag/thinking/page/1/">thinking</a>
            
            <a class="tag" href="https://quotes.toscrape.com/tag/world/page/1/">world</a>
            
        </div>
    </div>

    <div class="quote" itemscope="" itemtype="http://schema.org/CreativeWork">
        <span class="text" itemprop="text">\u201CIt is our choices, Harry, that show what we truly are, far more than our abilities.\u201D</span>
        <span>by <small class="author" itemprop="author">J.K. Rowling</small>
        <a href="https://quotes.toscrape.com/author/J-K-Rowling">(about)</a>
        </span>
        <div class="tags">
            Tags:
            <meta class="keywords" itemprop="keywords" content="abilities,choices"> 
            
            <a class="tag" href="https://quotes.toscrape.com/tag/abilities/page/1/">abilities</a>
            
            <a class="tag" href="https://quotes.toscrape.com/tag/choices/page/1/">choices</a>
            
        </div>
    </div>

    <div class="quote" itemscope="" itemtype="http://schema.org/CreativeWork">
        <span class="text" itemprop="text">\u201CThere are only two ways to live your life. One is as though nothing is a miracle. The other is as though everything is a miracle.\u201D</span>
        <span>by <small class="author" itemprop="author">Albert Einstein</small>
        <a href="https://quotes.toscrape.com/author/Albert-Einstein">(about)</a>
        </span>
        <div class="tags">
            Tags:
            <meta class="keywords" itemprop="keywords" content="inspirational,life,live,miracle,miracles"> 
            
            <a class="tag" href="https://quotes.toscrape.com/tag/inspirational/page/1/">inspirational</a>
            
            <a class="tag" href="https://quotes.toscrape.com/tag/life/page/1/">life</a>
            
            <a class="tag" href="https://quotes.toscrape.com/tag/live/page/1/">live</a>
            
            <a class="tag" href="https://quotes.toscrape.com/tag/miracle/page/1/">miracle</a>
            
            <a class="tag" href="https://quotes.toscrape.com/tag/miracles/page/1/">miracles</a>
            
        </div>
    </div>

    <div class="quote" itemscope="" itemtype="http://schema.org/CreativeWork">
        <span class="text" itemprop="text">\u201CThe person, be it gentleman or lady, who has not pleasure in a good novel, must be intolerably stupid.\u201D</span>
        <span>by <small class="author" itemprop="author">Jane Austen</small>
        <a href="https://quotes.toscrape.com/author/Jane-Austen">(about)</a>
        </span>
        <div class="tags">
            Tags:
            <meta class="keywords" itemprop="keywords" content="aliteracy,books,classic,humor"> 
            
            <a class="tag" href="https://quotes.toscrape.com/tag/aliteracy/page/1/">aliteracy</a>
            
            <a class="tag" href="https://quotes.toscrape.com/tag/books/page/1/">books</a>
            
            <a class="tag" href="https://quotes.toscrape.com/tag/classic/page/1/">classic</a>
            
            <a class="tag" href="https://quotes.toscrape.com/tag/humor/page/1/">humor</a>
            
        </div>
    </div>

    <div class="quote" itemscope="" itemtype="http://schema.org/CreativeWork">
        <span class="text" itemprop="text">\u201CImperfection is beauty, madness is genius and it's better to be absolutely ridiculous than absolutely boring.\u201D</span>
        <span>by <small class="author" itemprop="author">Marilyn Monroe</small>
        <a href="https://quotes.toscrape.com/author/Marilyn-Monroe">(about)</a>
        </span>
        <div class="tags">
            Tags:
            <meta class="keywords" itemprop="keywords" content="be-yourself,inspirational"> 
            
            <a class="tag" href="https://quotes.toscrape.com/tag/be-yourself/page/1/">be-yourself</a>
            
            <a class="tag" href="https://quotes.toscrape.com/tag/inspirational/page/1/">inspirational</a>
            
        </div>
    </div>

    <div class="quote" itemscope="" itemtype="http://schema.org/CreativeWork">
        <span class="text" itemprop="text">\u201CTry not to become a man of success. Rather become a man of value.\u201D</span>
        <span>by <small class="author" itemprop="author">Albert Einstein</small>
        <a href="https://quotes.toscrape.com/author/Albert-Einstein">(about)</a>
        </span>
        <div class="tags">
            Tags:
            <meta class="keywords" itemprop="keywords" content="adulthood,success,value"> 
            
            <a class="tag" href="https://quotes.toscrape.com/tag/adulthood/page/1/">adulthood</a>
            
            <a class="tag" href="https://quotes.toscrape.com/tag/success/page/1/">success</a>
            
            <a class="tag" href="https://quotes.toscrape.com/tag/value/page/1/">value</a>
            
        </div>
    </div>

    <div class="quote" itemscope="" itemtype="http://schema.org/CreativeWork">
        <span class="text" itemprop="text">\u201CIt is better to be hated for what you are than to be loved for what you are not.\u201D</span>
        <span>by <small class="author" itemprop="author">Andr\xE9 Gide</small>
        <a href="https://quotes.toscrape.com/author/Andre-Gide">(about)</a>
        </span>
        <div class="tags">
            Tags:
            <meta class="keywords" itemprop="keywords" content="life,love"> 
            
            <a class="tag" href="https://quotes.toscrape.com/tag/life/page/1/">life</a>
            
            <a class="tag" href="https://quotes.toscrape.com/tag/love/page/1/">love</a>
            
        </div>
    </div>

    <div class="quote" itemscope="" itemtype="http://schema.org/CreativeWork">
        <span class="text" itemprop="text">\u201CI have not failed. I've just found 10,000 ways that won't work.\u201D</span>
        <span>by <small class="author" itemprop="author">Thomas A. Edison</small>
        <a href="https://quotes.toscrape.com/author/Thomas-A-Edison">(about)</a>
        </span>
        <div class="tags">
            Tags:
            <meta class="keywords" itemprop="keywords" content="edison,failure,inspirational,paraphrased"> 
            
            <a class="tag" href="https://quotes.toscrape.com/tag/edison/page/1/">edison</a>
            
            <a class="tag" href="https://quotes.toscrape.com/tag/failure/page/1/">failure</a>
            
            <a class="tag" href="https://quotes.toscrape.com/tag/inspirational/page/1/">inspirational</a>
            
            <a class="tag" href="https://quotes.toscrape.com/tag/paraphrased/page/1/">paraphrased</a>
            
        </div>
    </div>

    <div class="quote" itemscope="" itemtype="http://schema.org/CreativeWork">
        <span class="text" itemprop="text">\u201CA woman is like a tea bag; you never know how strong it is until it's in hot water.\u201D</span>
        <span>by <small class="author" itemprop="author">Eleanor Roosevelt</small>
        <a href="https://quotes.toscrape.com/author/Eleanor-Roosevelt">(about)</a>
        </span>
        <div class="tags">
            Tags:
            <meta class="keywords" itemprop="keywords" content="misattributed-eleanor-roosevelt"> 
            
            <a class="tag" href="https://quotes.toscrape.com/tag/misattributed-eleanor-roosevelt/page/1/">misattributed-eleanor-roosevelt</a>
            
        </div>
    </div>

    <div class="quote" itemscope="" itemtype="http://schema.org/CreativeWork">
        <span class="text" itemprop="text">\u201CA day without sunshine is like, you know, night.\u201D</span>
        <span>by <small class="author" itemprop="author">Steve Martin</small>
        <a href="https://quotes.toscrape.com/author/Steve-Martin">(about)</a>
        </span>
        <div class="tags">
            Tags:
            <meta class="keywords" itemprop="keywords" content="humor,obvious,simile"> 
            
            <a class="tag" href="https://quotes.toscrape.com/tag/humor/page/1/">humor</a>
            
            <a class="tag" href="https://quotes.toscrape.com/tag/obvious/page/1/">obvious</a>
            
            <a class="tag" href="https://quotes.toscrape.com/tag/simile/page/1/">simile</a>
            
        </div>
    </div>

    <nav>
        <ul class="pager">
            
            
            <li class="next">
                <a href="https://quotes.toscrape.com/page/2/">Next <span aria-hidden="true">\u2192</span></a>
            </li>
            
        </ul>
    </nav>
    </div>
    <div class="col-md-4 tags-box">
        
            <h2>Top Ten tags</h2>
            
            <span class="tag-item">
            <a class="tag" style="font-size: 28px" href="https://quotes.toscrape.com/tag/love/">love</a>
            </span>
            
            <span class="tag-item">
            <a class="tag" style="font-size: 26px" href="https://quotes.toscrape.com/tag/inspirational/">inspirational</a>
            </span>
            
            <span class="tag-item">
            <a class="tag" style="font-size: 26px" href="https://quotes.toscrape.com/tag/life/">life</a>
            </span>
            
            <span class="tag-item">
            <a class="tag" style="font-size: 24px" href="https://quotes.toscrape.com/tag/humor/">humor</a>
            </span>
            
            <span class="tag-item">
            <a class="tag" style="font-size: 22px" href="https://quotes.toscrape.com/tag/books/">books</a>
            </span>
            
            <span class="tag-item">
            <a class="tag" style="font-size: 14px" href="https://quotes.toscrape.com/tag/reading/">reading</a>
            </span>
            
            <span class="tag-item">
            <a class="tag" style="font-size: 10px" href="https://quotes.toscrape.com/tag/friendship/">friendship</a>
            </span>
            
            <span class="tag-item">
            <a class="tag" style="font-size: 8px" href="https://quotes.toscrape.com/tag/friends/">friends</a>
            </span>
            
            <span class="tag-item">
            <a class="tag" style="font-size: 8px" href="https://quotes.toscrape.com/tag/truth/">truth</a>
            </span>
            
            <span class="tag-item">
            <a class="tag" style="font-size: 6px" href="https://quotes.toscrape.com/tag/simile/">simile</a>
            </span>
            
        
    </div>
</div>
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
