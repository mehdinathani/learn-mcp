// The widget build writes self-contained HTML files to widgets-dist/, and the
// Worker imports them as text to serve as ui:// resources.
declare module "*.html?raw" {
  const html: string;
  export default html;
}
