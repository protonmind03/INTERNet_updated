// Fixture for check-scope. Not compiled or run.
export function register(app: any, subRouter: any, router: any, helmet: any, express: any) {
  app.get("/api/sub/ok", (_req: any, res: any) => res.json({}));
  app.use(helmet());
  app.use(express.json());
  app.use("/api", (req: any, res: any, next: any) => next());
  app.use((_req: any, _res: any, next: any) => next());
  app.use("/api", (router));
  app.use(subRouter);
}
