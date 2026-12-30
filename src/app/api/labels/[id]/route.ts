import { appRoute } from "@/plugins/app-routes";

export const PATCH = appRoute("app-email", "labels/[id]", "PATCH");
export const DELETE = appRoute("app-email", "labels/[id]", "DELETE");
