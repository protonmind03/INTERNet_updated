// forms-core: the form code shared by the server and the PWA (Plan A, Task 3).
// my-pwa imports it as @forms-core (vite.config.ts and tsconfig.app.json map the
// alias here, and docxtemplater and pizzip to my-pwa's own node_modules), so this
// folder uses nothing Node-only and imports nothing outside itself.
export { fillTemplate, UnsupportedTagError, type FillData } from "./fill";
export { SOURCES, RECORD_SOURCES, LIST_SOURCES, INPUT_SOURCE, sourceOf, isPlainTag, type Field, type FieldSchema, type FieldType } from "./sources";
export { SAMPLE_RECORDS, sampleFillData } from "./sample";
