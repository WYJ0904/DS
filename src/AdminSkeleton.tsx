export function AdminSkeleton({ message = "正在核验管理员权限…" }: { message?: string }) {
  return <div aria-busy="true">
    <p role="status">{message}</p>
    <div className="skeleton-line" aria-hidden="true" />
    <div className="skeleton-line" aria-hidden="true" />
  </div>;
}
