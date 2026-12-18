export const $$ = (selector) => document.querySelectorAll(selector);

// add a proxy to $ that captures function calls and has a getter for ids:
export const $ = new Proxy(function(){}, {
  get: (target, prop) => {
    if(/^[a-zA-Z0-9]+$/.test(prop)) {
      return document.querySelector(`#${prop}`);
    }
  },
  apply: (target, thisArg, args) => {
    return document.querySelector(args[0]);
  }
});

export const showEl = (el) => {
  if(el.style.display !== 'none') return;
  el.style.display = el.dataset.originalDisplayValue || '';
};
export const hideEl = (el) => {
  if(el.style.display === 'none') return;
  el.dataset.originalDisplayValue = el.style.display;
  el.style.display = 'none';
};

export const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function importStylesheet(src) {
  return new Promise(function (resolve, reject) {
    let link = document.createElement('link');
    link.href = src;
    link.rel = 'stylesheet';
    link.onload = () => resolve(link);
    link.onerror = () => reject(new Error(`Style load error for ${src}`));
    document.head.append(link);
  });
}


export function htmlToElement(html) {
  var template = document.createElement('template');
  html = html.trim();
  template.innerHTML = html;
  return template.content.firstChild;
}
