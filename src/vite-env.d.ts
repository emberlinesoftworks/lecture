// vite gives a bundled file's url with ?url (used for pdf.js's worker)
declare module "*?url" {
  const url: string;
  export default url;
}

// and a file's text with ?raw (the license notices)
declare module "*?raw" {
  const text: string;
  export default text;
}

// a stylesheet imported for what it does: mathlive's fonts, bundled with the app
declare module "mathlive/fonts.css";
