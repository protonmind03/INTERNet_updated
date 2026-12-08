import type { FilterRegistry } from "../registry";
import { traineesRegistry } from "./trainees";
import {
  attendanceRegistry,
  companiesRegistry,
  documentsRegistry,
  journalsRegistry,
  supervisorsRegistry,
} from "./core";
import {
  auditRegistry,
  concernsRegistry,
  evaluationsRegistry,
  siteVisitsRegistry,
} from "./oversight";

export const REGISTRIES: Readonly<Record<string, FilterRegistry>> = Object.freeze({
  trainees: traineesRegistry,
  supervisors: supervisorsRegistry,
  companies: companiesRegistry,
  documents: documentsRegistry,
  attendance: attendanceRegistry,
  journals: journalsRegistry,
  evaluations: evaluationsRegistry,
  concerns: concernsRegistry,
  site_visits: siteVisitsRegistry,
  audit: auditRegistry,
});

export function getRegistry(name: string): FilterRegistry | null {
  return Object.prototype.hasOwnProperty.call(REGISTRIES, name) ? REGISTRIES[name] : null;
}

export {
  traineesRegistry,
  supervisorsRegistry,
  companiesRegistry,
  documentsRegistry,
  attendanceRegistry,
  journalsRegistry,
  evaluationsRegistry,
  concernsRegistry,
  siteVisitsRegistry,
  auditRegistry,
};
