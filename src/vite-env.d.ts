// vite gives a bundled file's url with ?url (used for pdf.js's worker)
declare module "*?url" {
  const url: string;
  export default url;
}
