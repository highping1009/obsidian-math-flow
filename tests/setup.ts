/**
 * Polyfills Obsidian's global DOM helper methods (`createEl`, `createDiv`, `createSpan`,
 * `HTMLElement.prototype.createEl/createDiv/createSpan/addClass`, `Node.prototype.instanceOf`)
 * inside HappyDOM for unit and property tests.
 */
type MockDomElementInfo = {
  cls?: string | string[];
  text?: string;
  attr?: Record<string, string | number | boolean | null>;
};

function applyInfo(el: HTMLElement, info?: MockDomElementInfo | string): HTMLElement {
  if (!info) return el;
  if (typeof info === "string") {
    el.className = info;
    return el;
  }
  if (info.cls) {
    el.className = Array.isArray(info.cls) ? info.cls.join(" ") : info.cls;
  }
  if (info.text !== undefined) {
    el.textContent = info.text;
  }
  if (info.attr) {
    for (const [k, v] of Object.entries(info.attr)) {
      if (v !== null && v !== undefined) {
        el.setAttribute(k, String(v));
      }
    }
  }
  return el;
}

function createElPolyfill<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  o?: MockDomElementInfo | string
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  applyInfo(el, o);
  return el;
}

(globalThis as Record<string, unknown>).createEl = createElPolyfill;
(globalThis as Record<string, unknown>).createDiv = (o?: MockDomElementInfo | string) =>
  createElPolyfill("div", o);
(globalThis as Record<string, unknown>).createSpan = (o?: MockDomElementInfo | string) =>
  createElPolyfill("span", o);

const proto = HTMLElement.prototype as unknown as Record<string, unknown>;
if (!proto.createEl) {
  proto.createEl = function <K extends keyof HTMLElementTagNameMap>(
    this: HTMLElement,
    tag: K,
    o?: MockDomElementInfo | string
  ) {
    const child = createElPolyfill(tag, o);
    this.appendChild(child);
    return child;
  };
}
if (!proto.createDiv) {
  proto.createDiv = function (this: HTMLElement, o?: MockDomElementInfo | string) {
    const child = createElPolyfill("div", o);
    this.appendChild(child);
    return child;
  };
}
if (!proto.createSpan) {
  proto.createSpan = function (this: HTMLElement, o?: MockDomElementInfo | string) {
    const child = createElPolyfill("span", o);
    this.appendChild(child);
    return child;
  };
}
if (!proto.addClass) {
  proto.addClass = function (this: HTMLElement, ...classes: string[]) {
    this.classList.add(...classes);
  };
}

const nodeProto = Node.prototype as unknown as Record<string, unknown>;
if (!nodeProto.instanceOf) {
  nodeProto.instanceOf = function <T>(
    this: Node,
    ctor: new (...args: never[]) => T
  ): this is T {
    return this instanceof ctor;
  };
}
