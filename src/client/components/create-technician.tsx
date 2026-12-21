import { useMemo, useState } from "preact/hooks";
import { useApp } from "../context";
import type { StockLocation } from "../types";
import { X } from "lucide-preact";
import { useBackLayer } from "../hooks/use-back-layer";

export function CreateTechnician({
  onClose,
  vans = [],
  warehouses = [],
  onCreated,
}: {
  onClose: () => void;
  vans?: StockLocation[];
  warehouses?: StockLocation[];
  onCreated?: () => Promise<void> | void;
}) {
  const { addTechnician, setError } = useApp();

  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [phone, setPhone] = useState("");
  const [color, setColor] = useState("#16a34a");
  const [assignedVanId, setAssignedVanId] = useState("");
  const [warehouseId, setWarehouseId] = useState("");
  const [submitting, setSubmitting] = useState(false);

  useBackLayer({
    open: true,
    id: "create-technician-modal",
    disabled: submitting,
    onClose,
  });

  const activeVans = useMemo(() => vans.filter((v) => Number(v.active ?? 1) === 1), [vans]);
  const activeWarehouses = useMemo(() => warehouses.filter((w) => Number(w.active ?? 1) === 1), [warehouses]);
  const selectedVan = useMemo(() => activeVans.find((v) => v.id === assignedVanId) || null, [activeVans, assignedVanId]);

  const handleSubmit = async (e: Event) => {
    e.preventDefault();
    if (!name.trim()) {
      setError("Name is required");
      return;
    }
    setSubmitting(true);
    try {
      await addTechnician({
        name: name.trim(),
        email,
        phone,
        color,
        assigned_van_id: assignedVanId || null,
        warehouse_id: warehouseId || null,
      });
      await onCreated?.();
      onClose();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div class="modal-overlay" onClick={onClose}>
      <div class="modal modal-sm" onClick={(e) => e.stopPropagation()}>
        <div class="modal-header">
          <h2>Add Technician</h2>
          <button type="button" class="btn-icon" onClick={onClose}>
            <X size={18} />
          </button>
        </div>
        <form onSubmit={handleSubmit}>
          <div class="form-grid">
            <div class="form-group full-width">
              <label>Name *</label>
              <input
                type="text"
                value={name}
                onInput={(e) => setName((e.target as HTMLInputElement).value)}
                required
                placeholder="Jane Doe"
              />
            </div>
            <div class="form-group">
              <label>Email</label>
              <input type="email" value={email} onInput={(e) => setEmail((e.target as HTMLInputElement).value)} />
            </div>
            <div class="form-group">
              <label>Phone</label>
              <input type="tel" value={phone} onInput={(e) => setPhone((e.target as HTMLInputElement).value)} />
            </div>
            <div class="form-group">
              <label>Color</label>
              <input type="color" value={color} onChange={(e) => setColor((e.target as HTMLInputElement).value)} />
            </div>
            {activeVans.length > 0 && (
              <div class="form-group full-width">
                <label>Assigned Van</label>
                <select
                  value={assignedVanId}
                  onChange={(e) => setAssignedVanId((e.target as HTMLSelectElement).value)}
                >
                  <option value="">No van assigned</option>
                  {activeVans.map((v) => (
                    <option key={v.id} value={v.id}>
                      {v.name}
                      {v.technician_name ? ` (currently ${v.technician_name})` : ""}
                      {v.warehouse_name ? ` · ${v.warehouse_name}` : ""}
                    </option>
                  ))}
                </select>
                {selectedVan?.technician_name && (
                  <div class="fleet-inline-hint">
                    Assigning <strong>{selectedVan.name}</strong> will reassign it from{" "}
                    <strong>{selectedVan.technician_name}</strong>.
                  </div>
                )}
              </div>
            )}
            {activeWarehouses.length > 0 && (
              <div class="form-group full-width">
                <label>
                  Home Warehouse
                  {selectedVan?.warehouse_name ? " (inherited from van)" : " (fallback when no van assigned)"}
                </label>
                {selectedVan?.warehouse_name ? (
                  <div class="fleet-inherited-box">
                    Inherited from {selectedVan.name}: <strong>{selectedVan.warehouse_name}</strong>
                  </div>
                ) : (
                  <select
                    value={warehouseId}
                    onChange={(e) => setWarehouseId((e.target as HTMLSelectElement).value)}
                  >
                    <option value="">No home warehouse</option>
                    {activeWarehouses.map((w) => (
                      <option key={w.id} value={w.id}>
                        {w.name}
                        {w.address ? ` — ${w.address}` : ""}
                      </option>
                    ))}
                  </select>
                )}
              </div>
            )}
          </div>
          <div class="modal-footer">
            <button type="button" class="btn" onClick={onClose}>
              Cancel
            </button>
            <button type="submit" class="btn btn-primary" disabled={submitting}>
              {submitting ? "Adding..." : "Add Technician"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
