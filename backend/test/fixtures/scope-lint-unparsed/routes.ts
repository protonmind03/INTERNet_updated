// Fixture for check-scope. Not compiled or run.
export function register(app: any, router: any, base: string) {
  app.get("/api/ok/one", (_req: any, res: any) => res.json({}));
  router.get("/api/hidden/router", (_req: any, res: any) => res.json({}));
  app.post(base + "/hidden/concat", (_req: any, res: any) => res.json({}));
  app.use("/api/sub", subRouter);
}
