import { useEffect, useRef, type ReactNode, type RefObject } from "react";

/** The smallest scale of the content in a cell. A text that needs less is cut at the bottom of the cell. */
const FIT_MIN = 0.25;
/** Steps of the search for the scale: each halves the range, so 8 steps find it to 0.003. */
const FIT_STEPS = 8;

/**
 * Fits the content in a cell (`--ov-fit` on `box`, never above 1). The content always fills the cell: at scale `s`
 * it is laid out at the cell size divided by `s` and then scaled by `s`, so it covers the cell in both directions.
 * The scale is the largest that lets the text fit the height at the full width: a short text stays at 1, and a long
 * comment gets smaller type over the whole width of the cell, not a narrow column. It measures again when the cell
 * or the content changes.
 */
export function useFitScale(box: RefObject<HTMLDivElement | null>): void {
  useEffect(() => {
    const element: HTMLDivElement | null = box.current;
    if (!element) return;
    const fits = (content: HTMLElement, scale: number): boolean => {
      element.style.setProperty("--ov-fit", String(scale));
      // The content is at least the cell height divided by the scale (min-height): taller means the text needs more.
      return content.scrollHeight * scale <= element.clientHeight + 1;
    };
    const measure = (): void => {
      const content: Element | null | undefined = element.firstElementChild?.firstElementChild;
      if (!(content instanceof HTMLElement) || element.clientHeight === 0) return;
      if (fits(content, 1)) return;
      let low: number = FIT_MIN;
      let high: number = 1;
      for (let step = 0; step < FIT_STEPS; step += 1) {
        const middle: number = (low + high) / 2;
        if (fits(content, middle)) low = middle;
        else high = middle;
      }
      element.style.setProperty("--ov-fit", String(low));
    };
    const sizes = new ResizeObserver(measure);
    const watch = (): void => {
      sizes.disconnect();
      sizes.observe(element);
      measure();
    };
    const changes = new MutationObserver(watch);
    changes.observe(element, { childList: true, subtree: true, characterData: true });
    watch();
    return (): void => {
      sizes.disconnect();
      changes.disconnect();
    };
  }, [box]);
}

/**
 * One card in its grid cell, as the content layers show theirs: it fills the cell, and its type gets smaller when
 * its text is higher than the cell (useFitScale). `type` names the content for checks.
 */
export function FitStage({ type, children }: Readonly<{ type: string; children: ReactNode }>): ReactNode {
  const box = useRef<HTMLDivElement | null>(null);
  useFitScale(box);
  return (
    <div className="ov-fit" ref={box}>
      <div className="ov-stage" data-overlay-type={type}>
        {children}
      </div>
    </div>
  );
}
