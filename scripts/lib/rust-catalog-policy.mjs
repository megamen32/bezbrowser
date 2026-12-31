// Emit only server-owned schemas. The running server receives tab schemas
// from the connected extension, not from this build's extension checkout.
export function serverTools(definitions, tabTools) {
  return definitions
    .filter(({name}) => !tabTools.has(name))
    .map(({taskSupport, ...tool}) => tool);
}
