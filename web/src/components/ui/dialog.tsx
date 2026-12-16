import * as DialogPrimitive from "@radix-ui/react-dialog";
import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { onAppError } from "../../lib";
import { Button } from "./button";

/** Radix Dialog with our styling. Focus trap, Esc, aria wiring come from Radix. */
export function Dialog({ open, onOpenChange, title, description, children }: { open: boolean; onOpenChange: (o: boolean) => void; title: string; description?: ReactNode; children?: ReactNode }) {
  return (
    <DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="fixed inset-0 z-40 bg-ink/30 backdrop-blur-[1px]" />
        <DialogPrimitive.Content className="fixed top-1/2 left-1/2 z-50 w-[440px] max-w-[92vw] -translate-x-1/2 -translate-y-1/2 rounded-xl border border-line bg-white p-5 shadow-xl">
          <DialogPrimitive.Title className="text-[16px] font-semibold">{title}</DialogPrimitive.Title>
          {description && <DialogPrimitive.Description className="mt-1.5 text-[13px] text-muted">{description}</DialogPrimitive.Description>}
          {children}
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}

type ConfirmOptions = { title: string; description?: ReactNode; confirmLabel?: string; tone?: "primary" | "danger" };
const ConfirmContext = createContext<(o: ConfirmOptions) => Promise<boolean>>(async () => false);

/** Promise-based confirm() replacement: `if (await confirm({...})) pay()`. */
export function ConfirmProvider({ children }: { children: ReactNode }) {
  const [opts, setOpts] = useState<ConfirmOptions | null>(null);
  const resolver = useRef<(v: boolean) => void>(() => {});
  const confirm = useCallback((o: ConfirmOptions) => {
    setOpts(o);
    return new Promise<boolean>((res) => (resolver.current = res));
  }, []);
  const close = (v: boolean) => {
    resolver.current(v);
    setOpts(null);
  };
  const [error, setError] = useState<string | null>(null);
  useEffect(() => onAppError(setError), []);
  return (
    <ConfirmContext.Provider value={confirm}>
      {children}
      <Dialog open={!!opts} onOpenChange={(o) => !o && close(false)} title={opts?.title ?? ""} description={opts?.description}>
        <div className="mt-5 flex justify-end gap-2">
          <Button onClick={() => close(false)}>Cancel</Button>
          <Button variant={opts?.tone === "danger" ? "danger" : "primary"} onClick={() => close(true)} autoFocus>
            {opts?.confirmLabel ?? "Confirm"}
          </Button>
        </div>
      </Dialog>
      <Dialog open={!!error} onOpenChange={(o) => !o && setError(null)} title="That didn't go through" description={error ?? undefined}>
        <div className="mt-5 flex justify-end">
          <Button variant="primary" onClick={() => setError(null)} autoFocus>
            OK
          </Button>
        </div>
      </Dialog>
    </ConfirmContext.Provider>
  );
}

export const useConfirm = () => useContext(ConfirmContext);
