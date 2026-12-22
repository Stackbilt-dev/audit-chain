// evidence-core and worker-observability use extensionless imports, which Worker
// bundlers resolve and Node does not. Inlining makes vitest bundle them too.
export default { test: { server: { deps: { inline: [/@stackbilt/] } } } };
