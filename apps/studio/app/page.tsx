import { Studio } from "@/components/Studio";
import { BACKEND } from "@/lib/backend";

export const dynamic = "force-dynamic";

export default function Page() {
  return <Studio backend={BACKEND} />;
}
