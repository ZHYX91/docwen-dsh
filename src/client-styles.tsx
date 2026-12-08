// Both the docked (300px) and overlay (280px) host panel can unmount independently.
// Declarative, locally scoped styles follow those surfaces and cannot style the host.
const styles = `
.docwen-dsh {
  box-sizing: border-box;
  min-inline-size: 0;
  max-inline-size: 100%;
  color: var(--dsw-alias-label-primary, inherit);
  font: var(--dsw-font-xs-13, inherit);
  overflow-wrap: anywhere;
}
.docwen-dsh :where(form, fieldset, div, label, legend, ul, ol, li, pre, details) {
  box-sizing: border-box;
  min-inline-size: 0;
  max-inline-size: 100%;
}
.docwen-dsh fieldset {
  margin: .65rem 0;
  padding: .6rem;
  border: 1px solid var(--dsw-alias-border-main, #a2a9b2);
  border-radius: var(--dsw-radius-sm, 6px);
}
.docwen-dsh legend { padding-inline: .25rem; }
.docwen-dsh label { display: block; margin-block: .4rem .25rem; }
.docwen-dsh :where(input, select, textarea, button) {
  box-sizing: border-box;
  max-inline-size: 100%;
  min-inline-size: 0;
  font: inherit;
  color: inherit;
}
.docwen-dsh :where(input:not([type=checkbox]), select, textarea) {
  display: block;
  inline-size: 100%;
  margin-block: .25rem .45rem;
  padding: .35rem .45rem;
  border: 1px solid var(--dsw-alias-border-main, #a2a9b2);
  border-radius: var(--dsw-radius-xs, 4px);
  background: var(--dsw-alias-bg-base, Canvas);
}
.docwen-dsh input[type=file] { padding: .25rem 0; border: 0; background: transparent; }
.docwen-dsh input[type=checkbox] { margin-inline: 0 .35rem; vertical-align: middle; }
.docwen-dsh button {
  margin-block: .2rem;
  padding: .3rem .55rem;
  border: 1px solid var(--dsw-alias-border-main, #a2a9b2);
  border-radius: var(--dsw-radius-xs, 4px);
  background: var(--dsw-alias-bg-layer-1, ButtonFace);
  white-space: normal;
  overflow-wrap: anywhere;
  cursor: pointer;
}
.docwen-dsh button:disabled { opacity: .55; cursor: default; }
.docwen-dsh :where(button, input, select, textarea, summary, a):focus-visible {
  outline: 2px solid var(--dsw-focus-ring-color, #466cff);
  outline-offset: 2px;
}
.docwen-dsh :where(p, ul, ol, pre) { margin-block: .65rem; }
.docwen-dsh :where(ul, ol) { padding-inline-start: 1.2rem; }
.docwen-dsh li { margin-block: .45rem; }
.docwen-dsh a { color: var(--dsw-alias-state-business-primary, LinkText); overflow-wrap: anywhere; }
.docwen-dsh pre { padding: .5rem; background: var(--dsw-alias-bg-base, Canvas); border-radius: 4px; }
.docwen-dsh summary { cursor: pointer; }
.docwen-dsh h4 { margin-block: 1rem .5rem; }
.docwen-dsh-actions {
  display: flex;
  flex-wrap: wrap;
  gap: .3rem;
}
.docwen-dsh-actions button { margin-block: 0; }
.docwen-dsh :where([data-docwen-workbench], [data-docwen-results]) {
  scroll-margin-block: .4rem;
}
`

export function ClientStyles() { return <style>{styles}</style> }
