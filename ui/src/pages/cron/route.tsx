import { definePage, redirect } from "@openclaw/uirouter";
import { pathForRoute, routePageSpec } from "../../app-route-paths.ts";
import type { ApplicationContext } from "../../app/context.ts";
import { resolveCronRouteData } from "./route-model.ts";

export const page = definePage({
  ...routePageSpec("cron"),
  loaderDeps: (_context: Pick<ApplicationContext, "basePath">, { search }) => search,
  loader: (context: Pick<ApplicationContext, "basePath">, { deps }) => {
    const target = resolveCronRouteData(deps);
    return target.jobId || target.create || target.setup || target.activity
      ? deps
      : redirect({
          pathname: pathForRoute("activity", context.basePath),
          search: "?view=watching",
          hash: "",
        });
  },
  component: () => import("./cron-page.tsx"),
});
