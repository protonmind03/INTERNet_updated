// The cache the official form files are kept in (Plan A, Task 7), shared by the app
// (lib/formLibrary.ts puts them there) and the service worker (which keeps it through
// app updates). Its own file, so the worker imports nothing else of the app.
export const TEMPLATE_CACHE = "form-templates-v1";
