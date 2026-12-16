export function AccountingView() {
  return (
    <div class="accounting-workspace">
      <iframe
        src="/accounting/"
        title="Accounting Workspace"
        class="accounting-iframe"
        allow="clipboard-read; clipboard-write"
      />
    </div>
  );
}
