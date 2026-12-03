"use client";

import AppLayout from "./AppLayout";
import PageSkeleton from "@/components/ui/PageSkeleton";

/**
 * Loading screen for dynamic routes (used by their loading.tsx). It lets Next.js prefetch it and switch
 * to it the moment a link is clicked, instead of keeping the old page on screen until the new route
 * arrives. The sidebar and header look exactly like the page's own; only the content is a skeleton.
 */
export default function RouteLoading({ cards = 3 }: { cards?: number }) {
  return (
    <AppLayout passive>
      <PageSkeleton cards={cards} />
    </AppLayout>
  );
}
