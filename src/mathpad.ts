// the math box for test answers. math shows up as math while you type it, like a graphing
// calculator: "/" makes a fraction, "^" a power, "sqrt" a root, "pi" π, "int" ∫. the keys
// under it put in what's hard to type. this file loads the first time a test needs it, so
// the app opens as fast as before
import { MathfieldElement } from "mathlive";
import "mathlive/fonts.css";

// the fonts come with the app (fonts.css above), and it makes no sounds
MathfieldElement.fontsDirectory = null;
MathfieldElement.soundsDirectory = null;

type MathKey = { label: string; name: string; latex: string; kind?: "word" };

// #@ is what's just before the cursor, #0 what's selected (or an empty spot), #? an empty spot
// to fill in. the cursor goes to the first empty spot
const MATH_KEYS: MathKey[] = [
  { label: "x²", name: "Squared", latex: "#@^{2}" },
  { label: "xⁿ", name: "To a power", latex: "#@^{#?}" },
  { label: "√", name: "Square root", latex: "\\sqrt{#0}" },
  { label: "ⁿ√", name: "Root", latex: "\\sqrt[#?]{#0}" },
  { label: "a⁄b", name: "Fraction", latex: "\\frac{#@}{#?}" },
  { label: "|x|", name: "Absolute value", latex: "\\left|#0\\right|" },
  { label: "( )", name: "Parentheses", latex: "\\left(#0\\right)" },
  { label: "π", name: "Pi", latex: "\\pi" },
  { label: "θ", name: "Theta", latex: "\\theta" },
  { label: "sin", name: "Sine", latex: "\\sin\\left(#0\\right)", kind: "word" },
  { label: "cos", name: "Cosine", latex: "\\cos\\left(#0\\right)", kind: "word" },
  { label: "tan", name: "Tangent", latex: "\\tan\\left(#0\\right)", kind: "word" },
  { label: "ln", name: "Natural log", latex: "\\ln\\left(#0\\right)", kind: "word" },
  { label: "log", name: "Log", latex: "\\log\\left(#0\\right)", kind: "word" },
  { label: "eˣ", name: "e to a power", latex: "e^{#0}" },
  { label: "∞", name: "Infinity", latex: "\\infty" },
  { label: "±", name: "Plus or minus", latex: "\\pm" },
  { label: "≠", name: "Not equal", latex: "\\ne" },
  { label: "∫", name: "Integral", latex: "\\int #0\\,dx" },
  { label: "∫ₐᵇ", name: "Integral from a to b", latex: "\\int_{#?}^{#?} #0\\,dx" },
  { label: "d⁄dx", name: "Derivative", latex: "\\frac{d}{dx}\\left(#0\\right)" },
  { label: "lim", name: "Limit", latex: "\\lim_{#?\\to #?} #0", kind: "word" },
  { label: "Σ", name: "Sum", latex: "\\sum_{#?}^{#?} #0" },
  { label: "≤", name: "Less than or equal", latex: "\\le" },
  { label: "≥", name: "Greater than or equal", latex: "\\ge" },
  { label: "→", name: "Goes to", latex: "\\to" },
  { label: "°", name: "Degrees", latex: "^{\\circ}" },
];

// MathLive marks the spots you haven't filled in. what's saved leaves them out, and the
// empty limits they leave behind (typing "int" gives ∫ with a spot above and below)
function withoutBlanks(latex: string) {
  // a space where they were, so \int_{}^{}v doesn't turn into \intv
  return latex
    .replace(/\\placeholder(\[[^\]]*\])?\{[^{}]*\}/g, " ")
    .replace(/[_^]\{\s*\}/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

// what's in the box right now. read it straight from the box when it counts: its input events
// come a moment after the key, so Return right after typing used to lose the last of it
export function mathIn(field: MathfieldElement) {
  return withoutBlanks(field.getValue("latex-expanded"));
}

export type MathBox = { element: HTMLElement; field: MathfieldElement };

// the box itself, with "hint" showing while it's empty. onChange gets the math as LaTeX
export function makeMathBox(latex: string, hint: string, onChange: (latex: string) => void): MathBox {
  const element = document.createElement("div");
  element.className = "math-box";
  const field = new MathfieldElement();
  field.mathVirtualKeyboardPolicy = "manual";
  field.value = latex;
  field.setAttribute("aria-label", hint);
  const shown = document.createElement("span");
  shown.className = "math-box-hint";
  shown.textContent = hint;
  shown.setAttribute("aria-hidden", "true");
  const showHint = () => (shown.hidden = field.value.trim() !== "");
  field.addEventListener("input", () => {
    showHint();
    onChange(mathIn(field));
  });
  showHint();
  element.append(field, shown);
  // its own menu and keyboard buttons are for touch screens. the keys below do that here
  field.addEventListener("mount", () => {
    field.menuItems = [];
  });
  return { element, field };
}

// the keys for what's hard to type. clicking one keeps the cursor in the box
export function makeMathKeys(field: MathfieldElement) {
  const keys = document.createElement("div");
  keys.className = "math-keys";
  keys.setAttribute("role", "group");
  keys.setAttribute("aria-label", "Math keys");
  for (const key of MATH_KEYS) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = key.kind === "word" ? "math-key word" : "math-key";
    button.textContent = key.label;
    button.title = key.name;
    button.setAttribute("aria-label", key.name);
    // the box keeps the keyboard, so the key goes where the cursor was
    button.addEventListener("mousedown", (event) => event.preventDefault());
    button.addEventListener("click", () => {
      field.executeCommand(["insert", key.latex, { focus: true, selectionMode: "placeholder", format: "latex" }]);
      field.focus();
    });
    keys.append(button);
  }
  return keys;
}
