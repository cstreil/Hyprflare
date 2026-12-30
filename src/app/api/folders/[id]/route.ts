import { appRoute } from "@/plugins/app-routes";

export const PATCH = appRoute("app-email", "folders/[id]", "PATCH");
export const DELETE = appRoute("app-email", "folders/[id]", "DELETE");
