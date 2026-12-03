import Spinner from "./Spinner";

type LoadingButtonProps = React.ButtonHTMLAttributes<HTMLButtonElement> & {
  loading?: boolean;
  spinnerSize?: number;
};

/**
 * A normal <button> (pass the usual "btn btn-…" classes) that, while `loading`, is disabled and shows a
 * spinner over its label. The label stays in place but invisible, so the button keeps its exact size.
 */
export default function LoadingButton({ loading = false, spinnerSize, disabled, className = "", children, ...rest }: LoadingButtonProps) {
  return (
    <button
      {...rest}
      className={`${className}${loading ? " is-loading" : ""}`}
      disabled={disabled || loading}
      aria-busy={loading || undefined}
    >
      <span className="btn-label">{children}</span>
      {loading && (
        <span className="btn-spinner">
          <Spinner size={spinnerSize ?? (className.includes("btn-sm") || className.includes("btn-icon") ? 14 : 16)} />
        </span>
      )}
    </button>
  );
}
