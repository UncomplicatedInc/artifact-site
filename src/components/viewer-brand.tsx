"use client";

import { ArrowLeft } from "lucide-react";
import { BrandMark } from "@/components/brand-provider";

/** Shared header contents; callers retain their route and unsaved-change navigation guard. */
export default function ViewerBrand() {
  return <>
    <span aria-hidden="true"><ArrowLeft size={15} /></span>
    <picture className="viewer-brand-logo">
      <BrandMark size="viewer" />
    </picture>
  </>;
}
