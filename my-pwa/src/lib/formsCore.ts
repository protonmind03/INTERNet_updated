// The PWA's door to forms-core (backend/src/forms-core), the form code it shares with
// the server (Plan A, Task 3): fill an official form's .docx in the browser, so a
// trainee can print it offline from the cached file. The @forms-core alias is set in
// vite.config.ts and tsconfig.app.json; docxtemplater and pizzip resolve from this
// app's own node_modules, so the build never reaches into backend/node_modules.
export { fillTemplate, UnsupportedTagError, SOURCES, sourceOf } from '@forms-core'
export type { Field, FieldSchema, FieldType, FillData } from '@forms-core'
