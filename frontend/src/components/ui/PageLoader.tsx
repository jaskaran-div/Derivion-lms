import BrandLogo from "@/components/layout/BrandLogo";
import Spinner from "./Spinner";

/**
 * Full-screen loader for the moment before the app has started in the browser (and while a signed-out
 * visitor is being sent to the login page). It is part of the prerendered HTML, so the very first paint
 * shows it instead of a blank page. It fades in after a short delay so fast loads don't flash it.
 */
export default function PageLoader() {
  return (
    <div className="page-loader" role="status" aria-label="Loading">
      <BrandLogo height={28} />
      <span style={{ color: "var(--primary)" }}>
        <Spinner size={22} />
      </span>
    </div>
  );
}
