/*
| Moved to src/auth/scope.ts (Plan B Task 2): one fail-closed scope for every
| role, from role grants. Kept as a re-export for the routes that import it
| from here; deleted in Plan B Task 5 once they import auth/scope.ts.
*/
export {
  currentScope,
  outsideScope,
  scopeCondition,
  traineeInScope as studentInScope,
  withScope,
  type Scope,
} from "../auth/scope";
