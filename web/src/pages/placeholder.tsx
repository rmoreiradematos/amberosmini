import { Page } from "../ui";

/** Pages whose module isn't built yet say so, instead of pretending. */
export function Placeholder({ title, stage }: { title: string; stage: string }) {
  return (
    <Page title={title}>
      <p className="text-[13px] text-muted">{stage}</p>
    </Page>
  );
}
