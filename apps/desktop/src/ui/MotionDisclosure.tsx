import { useLayoutEffect, useState, type ReactNode } from "react";

// Keep closing content available for the shared 180ms transition and its last frame.
const exitTimeout = 200;
const reducedMotion = () => window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches === true;

export function useMotionPresence(open: boolean) {
  const [retained, setRetained] = useState(open);
  useLayoutEffect(() => {
    if (open || reducedMotion()) {
      setRetained(open);
      return;
    }
    if (!retained) return;
    const timer = window.setTimeout(() => setRetained(false), exitTimeout);
    return () => window.clearTimeout(timer);
  }, [open, retained]);
  return open || (retained && !reducedMotion());
}

export function MotionDisclosure({ open, children, id, className = "" }: {
  open: boolean; children: ReactNode; id?: string; className?: string;
}) {
  const present = useMotionPresence(open);
  return present ? <div id={id} className={`rd-motion-disclosure ${className}`.trim()} data-open={open}
    aria-hidden={open ? undefined : true} inert={open ? undefined : true}>
    <div className="rd-motion-clip"><div>{children}</div></div>
  </div> : null;
}
