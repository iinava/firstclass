import type { UserRole } from "@/types/auth"

/**
 * Permission matrix.
 *
 * Permissions are `<resource>:<action>` strings. Server actions call
 * `requirePermission()` — checking only in `proxy.ts` is not enough, because
 * a server action is a public HTTP endpoint that anyone with a session can POST
 * to directly, regardless of which page rendered the button.
 */
export const PERMISSIONS = [
  "dashboard:view",

  "customer:view",
  "customer:pick", // choose a customer in a form, without the Customers screen
  "customer:create",
  "customer:update",
  "customer:delete",

  "lead:view",
  "lead:view_all", // without this, a user only sees leads assigned to them
  "lead:create",
  "lead:update",
  "lead:delete",
  "lead:assign",

  "itinerary:view",
  "itinerary:view_quotes", // without this, packages only: a quote carries one customer's price
  "itinerary:create",
  "itinerary:update",
  "itinerary:delete",
  "itinerary:publish",

  "booking:view",
  "booking:view_all",
  "booking:view_money", // trip value, received, balance, profit, invoice
  "booking:create",
  "booking:update",
  "booking:delete",
  "booking:cancel",

  "supplier:view",
  "supplier:pick", // choose a hotel in a form, without the Suppliers screen or its rates
  "supplier:create",
  "supplier:update",
  "supplier:delete",

  "vehicle:view",
  "vehicle:create",
  "vehicle:update",
  "vehicle:delete",

  "cost:view",
  "cost:create",
  "cost:update",
  "cost:delete",


  "payment:view",
  "payment:create",
  "payment:update",
  "payment:void",

  "expense:view",
  "expense:create",
  "expense:update",
  "expense:delete",
  "expense:approve",

  "hrms:view",
  "hrms:manage",
  "attendance:mark",
  /**
   * Decide a leave request. Deliberately narrower than `hrms:manage`: a manager
   * records leave, but only Admin and Super Admin approve or reject it.
   */
  "leave:approve",

  "payroll:view",
  /** Post a month's salaries to expenses. Irreversible, so Admin and above. */
  "payroll:run",

  "report:view",
  "report:financial",

  "user:view",
  "user:manage",

  "settings:view",
  "settings:manage",

  "audit:view",
] as const

export type Permission = (typeof PERMISSIONS)[number]

const ALL: Permission[] = [...PERMISSIONS]

const SALES: Permission[] = [
  "dashboard:view",
  "customer:view",
  "customer:create",
  "customer:update",
  "lead:view",
  "lead:create",
  "lead:update",
  "itinerary:view",
  "itinerary:view_quotes",
  "itinerary:create",
  "itinerary:update",
  "booking:view",
  "booking:view_money",
  "booking:create",
  "booking:update",
  "report:view",
]

const OPS: Permission[] = [
  "dashboard:view",
  "customer:view",
  "booking:view",
  "booking:view_all",
  "booking:view_money",
  "booking:update",
  "itinerary:view",
  "itinerary:view_quotes",
  "supplier:view",
  "supplier:create",
  "supplier:update",
  "vehicle:view",
  "vehicle:create",
  "vehicle:update",
  "cost:view",
  "cost:create",
  "cost:update",
  "cost:delete",
  "expense:view",
  "expense:create",
  "report:view",
]

const ACCOUNTS: Permission[] = [
  "dashboard:view",
  "customer:view",
  "booking:view",
  "booking:view_all",
  "booking:view_money",
  "supplier:view",
  "vehicle:view",
  "cost:view",
  "cost:update",
  "payment:view",
  "payment:create",
  "payment:update",
  "payment:void",
  "expense:view",
  "expense:create",
  "expense:update",
  "expense:approve",
  "report:view",
  "report:financial",
]

const MANAGER: Permission[] = [
  ...new Set<Permission>([
    ...SALES,
    ...OPS,
    ...ACCOUNTS,
    "lead:view_all",
    "lead:assign",
    "lead:delete",
    "booking:cancel",
    "booking:delete",
    "itinerary:publish",
    "itinerary:delete",
    "customer:delete",
    "hrms:view",
    "hrms:manage",
    "attendance:mark",
    // A manager prepares the month and checks the figures; posting it is not
    // theirs to do.
    "payroll:view",
    "audit:view",
  ]),
]

const STAFF: Permission[] = [
  "dashboard:view",
  "customer:view",
  "lead:view",
  "itinerary:view",
  "itinerary:view_quotes",
  "booking:view",
  "booking:view_money",
  "attendance:mark",
]

/**
 * Adds, edits and shares packages and trips, and nothing else. Never sees what
 * a trip is worth, and cannot cancel or delete one.
 */
const TRIP_DESK: Permission[] = [
  "itinerary:view",
  "itinerary:create",
  "itinerary:update",
  "itinerary:publish",
  "booking:view",
  "booking:view_all",
  "booking:create",
  "booking:update",
  "customer:pick",
  "supplier:pick",
]

export const ROLE_PERMISSIONS: Record<UserRole, Permission[]> = {
  superadmin: ALL,
  admin: ALL.filter((p) => p !== "user:manage"),
  manager: MANAGER,
  accounts: ACCOUNTS,
  sales: SALES,
  ops: OPS,
  staff: STAFF,
  trip_desk: TRIP_DESK,
}

export const ROLE_LABELS: Record<UserRole, string> = {
  superadmin: "Super Admin",
  admin: "Admin",
  manager: "Manager",
  accounts: "Accounts",
  sales: "Sales",
  ops: "Operations",
  staff: "Staff",
  trip_desk: "Trip Desk",
}

/** Pure check — safe to use on the client for hiding UI. */
export function hasPermission(
  role: UserRole | null | undefined,
  permission: Permission
): boolean {
  if (!role) return false
  return ROLE_PERMISSIONS[role]?.includes(permission) ?? false
}

export function hasAnyPermission(
  role: UserRole | null | undefined,
  permissions: Permission[]
): boolean {
  return permissions.some((p) => hasPermission(role, p))
}

/**
 * True when the user may see records they don't own. Sales staff are scoped to
 * their own leads/bookings; everyone above them sees the whole pipeline.
 */
export function canViewAll(
  role: UserRole | null | undefined,
  resource: "lead" | "booking"
): boolean {
  return hasPermission(role, `${resource}:view_all` as Permission)
}
