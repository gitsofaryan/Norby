"use client";

import { createElement, type ReactNode } from "react";

/**
 * A dependency-free stand-in for the slice of framer-motion's API the map
 * overlays use.
 *
 * framer-motion is ~41 KB gzipped and was landing in the map route's first
 * load, pushing the route over its mobile JS budget for enter/exit fades on
 * transient overlays. These components render the same DOM; motion-only props
 * are dropped, so the UI appears immediately instead of animating in.
 *
 * Anything that genuinely needs choreography should keep importing
 * framer-motion directly.
 */
const MOTION_ONLY_PROPS = new Set([
  "initial",
  "animate",
  "exit",
  "transition",
  "variants",
  "custom",
  "layout",
  "layoutId",
  "layoutDependency",
  "layoutScroll",
  "whileHover",
  "whileTap",
  "whileFocus",
  "whileDrag",
  "whileInView",
  "drag",
  "dragConstraints",
  "dragElastic",
  "dragMomentum",
  "dragPropagation",
  "onAnimationStart",
  "onAnimationComplete",
  "onUpdate",
  "onDragEnd",
  "viewport",
  "transformTemplate",
]);

function motionElement(tag: string) {
  function MotionElement({ children, ...props }: Record<string, unknown> & { children?: ReactNode }) {
    const domProps: Record<string, unknown> = {};
    for (const key of Object.keys(props)) {
      if (!MOTION_ONLY_PROPS.has(key)) domProps[key] = props[key];
    }
    return createElement(tag, domProps, children);
  }
  MotionElement.displayName = `MotionLite(${tag})`;
  return MotionElement;
}

export const motion = {
  div: motionElement("div"),
  span: motionElement("span"),
  button: motionElement("button"),
  p: motionElement("p"),
  section: motionElement("section"),
  ul: motionElement("ul"),
  li: motionElement("li"),
};

/** Renders its children directly; there is no exit animation to wait for. */
export function AnimatePresence({ children }: { children?: ReactNode }) {
  return <>{children}</>;
}
