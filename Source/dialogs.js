import { sanitizeHtml } from './text.js';

export async function prompt2(specs, opts={}) {

  if(!opts.backgroundColor) opts.backgroundColor = prompt2.defaults.backgroundColor ?? (getComputedStyle(document.body).getPropertyValue('background-color')==="rgba(0, 0, 0, 0)" ? "#e8e8e8" : getComputedStyle(document.body).getPropertyValue('background-color'));
  if(!opts.borderColor) opts.borderColor = prompt2.defaults.borderColor ?? "#eaeaea";
  if(!opts.borderRadius) opts.borderRadius = prompt2.defaults.borderRadius ?? "3px";

  let ctn = document.createElement("div");
  let sections = "";
  let structuredSectionsI = 0;
  let i = 0;
  for(let [key, spec] of Object.entries(specs)) {
    if(spec.type == "select") {
      sections += `
        <section class="structuredInputSection" data-is-hidden-extra="${spec.hidden === true ? "yes" : "no"}" style="${spec.hidden === true ? "display:none" : ""};">
          <div class="sectionLabel" style="${structuredSectionsI === 0 ? "margin-top:0;" : ""}">${spec.label}${spec.infoTooltip ? ` <span title="${sanitizeHtml(spec.infoTooltip)}" style="cursor:pointer;" onclick="alert(this.title)">ℹ️</span>` : ""}</div>
          <div style="display:flex;">
            <div style="flex-grow:1;">
              <select data-spec-key="${sanitizeHtml(key)}" value="${sanitizeHtml(spec.defaultValue)}" ${spec.disabled === true ? "disabled" : ""} style="width:100%;height:100%; padding:0.25rem;">${spec.options.map(o => `<option value="${sanitizeHtml(o.value)}" ${o.value === spec.defaultValue ? "selected" :""}>${sanitizeHtml(o.content) || sanitizeHtml(o.value)}</option>`).join("")}</select>
            </div>
          </div>
        </section>`;
      structuredSectionsI++;
    } else if(spec.type == "textLine") {
      sections += `
        <section class="structuredInputSection" data-is-hidden-extra="${spec.hidden === true ? "yes" : "no"}" style="${spec.hidden === true ? "display:none" : ""};">
          <div class="sectionLabel" style="${structuredSectionsI === 0 ? "margin-top:0;" : ""}">${spec.label}${spec.infoTooltip ? ` <span title="${sanitizeHtml(spec.infoTooltip)}" style="cursor:pointer;" onclick="alert(this.title)">ℹ️</span>` : ""}</div>
          <div style="display:flex;">
            <div style="flex-grow:1;">
              <input data-initial-focus="${spec.focus === true ? "yes" : "no"}" data-spec-key="${sanitizeHtml(key)}" ${spec.disabled === true ? "disabled" : ""} value="${sanitizeHtml(spec.defaultValue)}" style="width:100%;height:100%; border: 1px solid lightgrey; border-radius: 3px; padding: 0.25rem;" type="text" placeholder="${sanitizeHtml(spec.placeholder)}" ${spec.validationPattern ? `pattern="${sanitizeHtml(spec.validationPattern)}"` : ""}>
            </div>
          </div>
        </section>`;
      structuredSectionsI++;
    } else if(spec.type == "text") {
      sections += `
        <section class="structuredInputSection" data-is-hidden-extra="${spec.hidden === true ? "yes" : "no"}" style="${spec.hidden === true ? "display:none" : ""};">
          <div class="sectionLabel" style="${structuredSectionsI === 0 ? "margin-top:0;" : ""}">${spec.label}${spec.infoTooltip ? ` <span title="${sanitizeHtml(spec.infoTooltip)}" style="cursor:pointer;" onclick="alert(this.title)">ℹ️</span>` : ""}</div>
          <div style="display:flex;">
            <div style="flex-grow:1;">
              <textarea data-initial-focus="${spec.focus === true ? "yes" : "no"}" data-spec-key="${sanitizeHtml(key)}" ${spec.height === "fit-content" ? `data-height="fit-content"` : ``} ${spec.disabled === true ? "disabled" : ""} style="width:100%; ${spec.height === "fit-content" ? "" : `height:${sanitizeHtml(spec.height)}`}; min-height:${spec.minHeight ?? "4rem"}; max-height:${spec.maxHeight ?? "50vh"}; border: 1px solid lightgrey; border-radius: 3px; padding:0.25rem; ${spec.cssText || ""};" type="text" placeholder="${sanitizeHtml(spec.placeholder)}">${sanitizeHtml(spec.defaultValue)}</textarea>
            </div>
          </div>
        </section>`;
      structuredSectionsI++;
    } else if(spec.type == "buttons") {
      sections += `
        <section data-spec-key="${sanitizeHtml(key)}" class="structuredInputSection" data-is-hidden-extra="${spec.hidden === true ? "yes" : "no"}" style="${spec.hidden === true ? "display:none" : ""};">
          <div class="sectionLabel" style="${structuredSectionsI === 0 ? "margin-top:0;" : ""}">${spec.label ?? ""}${spec.infoTooltip ? ` <span title="${sanitizeHtml(spec.infoTooltip)}" style="cursor:pointer;" onclick="alert(this.title)">ℹ️</span>` : ""}</div>
          <div style="display:flex;">
            <div style="flex-grow:1;">
              ${spec.buttons.map(b => `<button ${b.disabled === true ? "disabled" : ""} style="width:100%; border: 1px solid lightgrey; border-radius: 3px; padding:0.25rem; ${b.cssText || ""};">${b.text}</button>`).join(" ")}
            </div>
          </div>
        </section>`;
      structuredSectionsI++;
    } else if(spec.type == "none") {
      sections += `
        <section data-spec-key="${sanitizeHtml(key)}" data-is-hidden-extra="${spec.hidden === true ? "yes" : "no"}" data-requires-element-insert="${typeof spec.html === "string" ? "no" : "yes"}" style="${spec.hidden === true ? "display:none" : ""};">
          ${typeof spec.html === "string" ? spec.html : ""}
        </section>`;
    }
    i++;
  }
  ctn.innerHTML = `
    <div class="promptModalInnerContainer${opts.multiColumn ? ' multiColumn' : ''}" style="background:rgba(0,0,0,0.2); position:fixed; top:0; left:0; right:0; bottom:0; z-index:9999999; display:flex; justify-content:center; align-items:center; color:inherit; font:inherit; padding:0.5rem;">
      <div style="width:${opts.multiColumn ? `min(${(opts.multiColumn === true ? 2 : Number(opts.multiColumn)) * 600}px, calc(100vw - 2rem))` : "600px"}; /* every popup is a whole multiple of the 600px column width */ background:${sanitizeHtml(opts.backgroundColor)}; height: min-content; padding:1rem; border:1px solid ${opts.borderColor}; border-radius:${opts.borderRadius}; box-shadow: 0px 1px 10px 3px rgb(130 130 130 / 24%); max-height: calc(100% - 1rem);display: flex; flex-direction: column;">
        <div class="sectionsContainer" style="overflow:auto;${opts.multiColumn ? " max-height:calc(100vh - 10rem);" : ""}">
          ${sections}
          ${Object.values(specs).find(s => s.hidden === true) ? `
          <div style="text-align:center; margin-top:1rem; display:flex; justify-content:center;">
            <button class="showHidden" style="padding: 0.25rem;">${opts.showHiddenInputsText || "Show hidden inputs"}</button>
          </div>
          ` : ""}
        </div>
        <div style="text-align:center; margin-top:1rem; ${opts.cancelButtonText === null ? "" : `display:flex; justify-content:space-between;`}">
          ${opts.cancelButtonText === null ? "" : `<button class="cancel" style="padding: 0.25rem;">${opts.cancelButtonText ?? "cancel"}</button>`}
          <button class="submit" style="padding: 0.25rem;">${opts.submitButtonText || "submit"}</button>
        </div>
      </div>
      <style>
        .promptModalInnerContainer .sectionsContainer > section .sectionLabel {
          margin:0.125rem 0;
          margin-top: 1rem;
          font-size:85%;
        }
        .promptModalInnerContainer .sectionsContainer input:invalid {
          background-color: lightpink;
        }
        .promptModalInnerContainer .sectionsContainer {
          -ms-overflow-style: none;  /* Internet Explorer 10+ */
          scrollbar-width: none;  /* Firefox */
        }
        .promptModalInnerContainer .sectionsContainer::-webkit-scrollbar { 
          display: none;  /* Safari and Chrome */
        }
        .promptModalInnerContainer .sectionsContainer.scrollFade {
          padding-bottom: 30px;
          -webkit-mask-image: linear-gradient(to bottom, black calc(100% - 30px), #ffffff00 100%);
          mask-image: linear-gradient(to bottom, black calc(100% - 30px), #ffffff00 100%);
        }
        /* Multi-column blueprint: see layoutColumns() below. */
        .promptModalInnerContainer.multiColumn .sectionsContainer > section,
        .promptModalInnerContainer.multiColumn .sectionsContainer .popupColumn > section {
          margin-bottom: 0.5rem;
        }
        .promptModalInnerContainer.multiColumn .sectionsContainer > section .sectionLabel,
        .promptModalInnerContainer.multiColumn .sectionsContainer .popupColumn > section .sectionLabel {
          margin-top: 0 !important;
        }
        .promptModalInnerContainer * {
          box-sizing: border-box;
        }
      </style>
    </div>
  `;
  document.body.appendChild(ctn);
  
  // Multi-column blueprint: items fill the leftmost column first, then the next; no item is split or spans columns. The columns are only as tall as they must be
  // (the smallest height that fits everything in the allowed number of columns, at most the viewport minus 10rem), and the popup is only as wide as the columns in use.
  // Columns have the same width whatever their number, so an item's height is measured where it stands. Called whenever heights or visibility may have changed.
  let columnSections = null;
  function layoutColumns() {
    if(!opts.multiColumn) return;
    const container = ctn.querySelector(".sectionsContainer");
    const box = container.parentElement;
    if(!columnSections) { // first call: all items go into one column of the single-column width, so they can be measured
      columnSections = [...container.children].filter(el => el.tagName === "SECTION");
      const row = document.createElement("div");
      row.className = "columnsRow";
      row.style.cssText = "display:flex; gap:2rem; align-items:flex-start;";
      const column = document.createElement("div");
      column.className = "popupColumn";
      column.style.cssText = "flex:1 1 0; min-width:0;";
      column.append(...columnSections);
      row.append(column);
      container.prepend(row);
      box.style.width = "min(600px, calc(100vw - 2rem))";
    }
    const row = container.querySelector(":scope > .columnsRow");
    const visible = columnSections.filter(el => el.offsetHeight > 0);
    const heights = visible.map(el => el.offsetHeight + (parseFloat(getComputedStyle(el).marginBottom) || 0));
    const maxColumns = Math.max(1, Math.min(opts.multiColumn === true ? 2 : Number(opts.multiColumn), Math.floor((window.innerWidth - 32) / 600)));
    const maxHeight = Math.max(200, window.innerHeight - 10 * (parseFloat(getComputedStyle(document.documentElement).fontSize) || 16));
    const pack = limit => {
      const groups = [[]];
      let used = 0;
      heights.forEach((h, i) => {
        if(used > 0 && used + h > limit) { groups.push([]); used = 0; }
        groups.at(-1).push(visible[i]);
        used += h;
      });
      return groups;
    };
    let lo = Math.max(0, ...heights), hi = Math.max(lo, maxHeight), groups;
    if(pack(hi).length <= maxColumns) {
      while(lo < hi) { // the smallest column height that still fits everything
        const mid = Math.floor((lo + hi) / 2);
        if(pack(mid).length <= maxColumns) hi = mid; else lo = mid + 1;
      }
      groups = pack(lo);
    } else { // too much for the allowed columns: fill them to the max height; the last one takes the rest and scrolls
      const all = pack(hi);
      groups = [...all.slice(0, maxColumns - 1), all.slice(maxColumns - 1).flat()];
    }
    groups[0].push(...columnSections.filter(el => !visible.includes(el))); // hidden items keep a place (the first column) until they show
    const current = [...row.children].map(col => [...col.children]);
    const unchanged = current.length === groups.length && groups.every((g, i) => g.length === current[i].length && g.every((el, j) => el === current[i][j]));
    box.style.width = `min(${groups.length * 600}px, calc(100vw - 2rem))`;
    if(unchanged) return;
    const active = ctn.contains(document.activeElement) ? document.activeElement : null; // moving items would drop the focus
    const selection = active && "selectionStart" in active ? [active.selectionStart, active.selectionEnd] : null;
    row.replaceChildren(...groups.map(group => {
      const column = document.createElement("div");
      column.className = "popupColumn";
      column.style.cssText = "flex:1 1 0; min-width:0;";
      column.append(...group);
      return column;
    }));
    if(active) { active.focus(); if(selection) try { active.setSelectionRange(...selection); } catch(e) {} }
  }
  layoutColumns();
  window.addEventListener("resize", function onResize() {
    if(!ctn.isConnected) window.removeEventListener("resize", onResize);
    else layoutColumns();
  });
  ctn.addEventListener("toggle", layoutColumns, true); // e.g. a <details> opened inside an item

  function updateFitHeights() { // settimeout to ensure rendered
    ctn.querySelectorAll("textarea[data-height=fit-content]").forEach(el => {
      let minHeight = el.offsetHeight; // textareas will always have min-height set, so we can use that via offsetHeight
      el.style.height = Math.max(minHeight, (el.scrollHeight+10)) + "px";
    });
    layoutColumns();
  }

  setTimeout(updateFitHeights, 5);

  if(ctn.querySelector("button.showHidden")) {
    ctn.querySelector("button.showHidden").onclick = () => {
      ctn.querySelectorAll('.sectionsContainer [data-is-hidden-extra=yes]').forEach(el => {
        el.style.display='';
        el.dataset.isHiddenExtra = "no";
      });
      ctn.querySelector("button.showHidden").remove();
      updateFitHeights();
      updateInputVisibilies();
    };
  }

  // insert non-string HTML elements for type==html specs
  let elementObjects = Object.values(specs).filter(s => s.html && typeof s.html !== "string").map(s => s.html);
  ctn.querySelectorAll('.sectionsContainer [data-requires-element-insert=yes]').forEach((el, i) => {
    el.append(elementObjects[i]);
  });

  // add onclick handlers for type==button specs
  let buttonSpecKeys = Object.entries(specs).filter(([key, spec]) => spec.type === "buttons").map(([key, spec]) => key);
  for(let key of buttonSpecKeys) {
    ctn.querySelectorAll(`.sectionsContainer [data-spec-key=${key}]`).forEach(el => {
      let buttonEls = [...el.querySelectorAll("button")];
      for(let i = 0; i < buttonEls.length; i++) {
        buttonEls[i].onclick = specs[key].buttons[i].onClick;
      }
    });
  }

  setTimeout(() => {
    // add scrollFade if sectionsContainer has scroll
    let sectionsContainerEl = ctn.querySelector(".promptModalInnerContainer .sectionsContainer");
    if(sectionsContainerEl.scrollHeight > sectionsContainerEl.offsetHeight) {
      sectionsContainerEl.classList.add("scrollFade");
    }
    // focus
    let focusEl = ctn.querySelector(".promptModalInnerContainer .sectionsContainer [data-initial-focus=yes]");
    if(focusEl) {
      focusEl.focus();
      focusEl.selectionStart = focusEl.value.length;
    }
  }, 5);

  // a spec can have a `show` function which determines whether it's shown based on the values of the other inputs
  function updateInputVisibilies() {
    const values = getAllValues();
    for(const el of [...ctn.querySelectorAll("[data-spec-key]")]) {
      const showFn = specs[el.dataset.specKey].show;
      if(!showFn) continue;
      if(showFn(values)) {
        el.closest('section').style.display = "";
      } else {
        el.closest('section').style.display = "none";
      }

      // the "show advanced" hidden-ness overrides the show() function
      if(el.closest("section").dataset.isHiddenExtra === "yes") {
        el.closest("section").style.display = "none";
      }
    }
    layoutColumns();
  }
  updateInputVisibilies();
  for(const el of [...ctn.querySelectorAll("[data-spec-key]")]) {
    el.addEventListener("input", updateInputVisibilies);
  }

  let promptResolver;

  if(opts.controls) {
    // add a proxy to the controls object so that we can read and write spec values from the outside
    opts.controls.data = new Proxy({}, {
      set: function(obj, prop, value) {
        let el = ctn.querySelector(`[data-spec-key=${prop}]`);
        if(!el) return true;
        el.value = value;
        updateInputVisibilies();
        return true;
      },
      get: function(obj, prop) {
        let el = ctn.querySelector(`[data-spec-key=${prop}]`);
        if(!el) return undefined;
        return el.value;
      }
    });
    opts.controls.submit = function() {
      ctn.querySelector("button.submit").click();
    };
    opts.controls.cancel = function() {
      promptResolver(null);
    };
  }

  function getAllValues() {
    let values = {};
    for(let el of [...ctn.querySelectorAll("[data-spec-key]")]) {
      if(el.tagName === "INPUT") {
        if(el.type == "file") {
          values[el.dataset.specKey] = el.files;
        } else {
          values[el.dataset.specKey] = el.value;
        }
      } else if(el.tagName === "TEXTAREA") {
        values[el.dataset.specKey] = el.value;
      } else if(el.tagName === "SELECT") {
        values[el.dataset.specKey] = el.value;
      }
    }
    return values;
  }

  let values = await new Promise((resolve) => {
    promptResolver = resolve;
    ctn.querySelector("button.submit").onclick = () => {
      let values = getAllValues();
      resolve(values);
    };
    if(ctn.querySelector("button.cancel")) {
      ctn.querySelector("button.cancel").onclick = () => {
        resolve(null);
      };
    }
  });
  ctn.remove();
  return values;
}
prompt2.defaults = {};


export function createFloatingWindow(opts={}) {

  if(!opts.backgroundColor) opts.backgroundColor = createFloatingWindow.defaults.backgroundColor ?? getComputedStyle(document.body).getPropertyValue('background-color');
  if(!opts.borderColor) opts.borderColor = createFloatingWindow.defaults.borderColor ?? "#eaeaea";
  if(!opts.borderRadius) opts.borderRadius = createFloatingWindow.defaults.borderRadius ?? "3px";
  if(!opts.initialWidth) opts.initialWidth = createFloatingWindow.defaults.initialWidth ?? 500;
  if(!opts.initialHeight) opts.initialHeight = createFloatingWindow.defaults.initialHeight ?? 300;

  // calculate centered `left` value based on initial width/height
  let left = Math.max(0, (window.innerWidth - opts.initialWidth) / 2);
  let top = Math.max(0, (window.innerHeight - opts.initialHeight) / 2);

  let tmp = document.createElement("div");
  tmp.innerHTML = `<div class="window" style="background-color:${opts.backgroundColor}; border:1px solid ${opts.borderColor}; border-radius:${opts.borderRadius}; width:${opts.initialWidth}px;height:${opts.initialHeight}px;z-index:999999999;position:fixed; top:${top}px; left:${left}px; box-shadow:0px 1px 10px 3px rgb(130 130 130 / 24%); display:flex; flex-direction:column;">
    <div class="header" style="user-select:none; cursor:move; border-bottom: 1px solid var(--border-color);display: flex;justify-content: space-between; padding:0.25rem;">
      <div>${opts.header || ""}</div>
      <div class="closeButton" style="min-width: 1.3rem; background: #9e9e9e; display: flex; justify-content: center; align-items: center; cursor: pointer; border-radius:${opts.borderRadius};">✖</div>
    </div>
    <div class="body" style="overflow:auto; width:100%; height:100%;">${opts.body || ""}</div>
    <div class="cornerResizeHandle" style="position:absolute; bottom:0; right:0; cursor:se-resize; user-select:none;width: 0; height: 0; border-style: solid; border-width: 0 0 10px 10px; border-color: transparent transparent #9e9e9e transparent;"></div>
  </div>
  `;
  let windowEl = tmp.firstElementChild;

  let headerEl = windowEl.querySelector(".header");
  let bodyEl = windowEl.querySelector(".body");
  let closeButtonEl = windowEl.querySelector(".closeButton");
  let cornerResizeHandle = windowEl.querySelector(".cornerResizeHandle");

  let mouseDown = false;
  let x = 0;
  let y = 0;
  headerEl.addEventListener("mousedown", (e) => {
    mouseDown = true;
    x = e.clientX;
    y = e.clientY;
  });
  document.documentElement.addEventListener("mouseup", () => {mouseDown=false; x=0; y=0;});
  document.documentElement.addEventListener('mouseleave', () => {mouseDown=false; x=0; y=0;});
  document.documentElement.addEventListener('contextmenu', () => {mouseDown=false; x=0; y=0;});
  document.documentElement.addEventListener('mousemove', (e) => {
    if(mouseDown) {
      let dx = e.clientX-x;
      let dy = e.clientY-y;
      windowEl.style.top = parseInt(windowEl.style.top) + dy + "px";
      windowEl.style.left = parseInt(windowEl.style.left) + dx + "px";
      x = e.clientX;
      y = e.clientY;
    }
  });
  // make windowEl resizable from the right-hand bottom corner (cornerResizeHandle element)
  // similar to above, but we alter width and height instead of top and left
  let mouseDown2 = false;
  let x2 = 0;
  let y2 = 0;
  cornerResizeHandle.addEventListener("mousedown", (e) => {
    mouseDown2 = true;
    x2 = e.clientX;
    y2 = e.clientY;
  });
  document.documentElement.addEventListener("mouseup", () => {mouseDown2=false; x2=0; y2=0;});
  document.documentElement.addEventListener('mouseleave', () => {mouseDown2=false; x2=0; y2=0;});
  document.documentElement.addEventListener('contextmenu', () => {mouseDown2=false; x2=0; y2=0;});
  document.documentElement.addEventListener('mousemove', (e) => {
    if(mouseDown2) {
      let dx = e.clientX-x2;
      let dy = e.clientY-y2;
      windowEl.style.height = parseInt(windowEl.style.height) + dy + "px";
      windowEl.style.width = parseInt(windowEl.style.width) + dx + "px";
      x2 = e.clientX;
      y2 = e.clientY;
    }
  });

  if(opts.appendTo) opts.appendTo.appendChild(windowEl);
  else document.body.appendChild(windowEl);

  const api = {
    ctn: windowEl,
    headerEl,
    bodyEl,
    hide: function() {
      // we don't just display:none because IIUC that can cause iframes in bodyEl to do weird stuff: https://github.com/whatwg/html/issues/1813
      windowEl.style.opacity = "0";
      windowEl.style.pointerEvents = "none";
    },
    show: function() {
      windowEl.style.opacity = "1";
      windowEl.style.pointerEvents = "auto";
    },
    delete: function() {
      windowEl.remove();
    }
  };

  if(opts.closeButtonAction === "hide") {
    closeButtonEl.addEventListener("click", () => api.hide());
  } else {
    closeButtonEl.addEventListener("click", () => api.delete());
  }

  return api;
}


export function createLoadingModal(initialContent, parentElement) {
  if(!parentElement) parentElement = document.body;
  let loadingModalCtn = document.createElement("div");
  loadingModalCtn.innerHTML = `<style>
    .loadingModalCtn-856246272937 {
      position: absolute;
      top: 0;
      left: 0;
      width: 100%;
      height: 100%;
      background-color: rgba(0,0,0,0.5);
      z-index: 100;
      display: flex;
      justify-content: center;
      align-items: center;
      padding: 1rem;
      z-index: 99999999;
    }
    .loadingModalContent-856246272937 {
      background-color: white;
      border-radius: 3px;
      background-color: var(--background);
      border-radius: var(--border-radius);
      padding: 1rem;
      text-align: center;
      box-shadow: 0px 1px 10px 3px rgb(130 130 130 / 24%);
    }
  </style>`
  let contentEl = document.createElement("div");
  contentEl.classList.add("loadingModalContent-856246272937");
  contentEl.innerHTML = initialContent || "";
  loadingModalCtn.appendChild(contentEl);
  loadingModalCtn.classList.add("loadingModalCtn-856246272937");
  parentElement.appendChild(loadingModalCtn);
  return {
    updateContent: function(content) {
      contentEl.innerHTML = content;
    },
    delete: function() {
      loadingModalCtn.remove();
    },
  }
}
