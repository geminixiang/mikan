import * as oci from "./oci.js";

type Run = (args: string[]) => Promise<{ stdout: string }>;
const installerLabel = "mikan.installer";

export async function sweepInstallers(run: Run, owner: string) {
  let removed = 0;
  const filters = oci.labelFilters([installerLabel, `${oci.workspaceLabel}=${owner}`]);
  const listed = await run(["ps", "-aq", "--no-trunc", ...filters]).catch(() => ({ stdout: "" }));
  for (const id of listed.stdout.split("\n").map((line) => line.trim())) {
    if (!oci.isInstanceId(id)) continue;
    const labels = await run(
      oci.inspectFields(id, oci.labelField(installerLabel), oci.labelField(oci.workspaceLabel)),
    ).catch(() => undefined);
    const [token, workspace] = labels?.stdout.trim().split("\t") ?? [];
    if (!token || workspace !== owner) continue;
    await run(["rm", "-f", id]);
    removed++;
  }
  return removed;
}
