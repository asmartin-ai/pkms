export type RouteId = "act" | "reference" | "life-os" | "read" | "fun" | "let-go";

export interface Route {
  id: RouteId;
  key: string;
  label: string;
  hint: string;
}

export const ROUTES: Route[];

export const ROUTE_IDS: RouteId[];
