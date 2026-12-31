import { useCallback, useEffect, useMemo, useState } from "preact/hooks";
import { useAdminPinCountdown } from "../hooks/use-admin-pin-countdown";
import {
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Copy,
  KeyRound,
  Lock,
  MonitorSmartphone,
  Pencil,
  Plus,
  RotateCcw,
  Save,
  Shield,
  ShieldAlert,
  ShieldCheck,
  ShieldOff,
  Sliders,
  Trash2,
  Unlock,
  UserCheck,
  UserPlus,
  Users,
  X,
} from "lucide-preact";
import { api } from "../api";
import { useApp } from "../context";
import { useBackLayer } from "../hooks/use-back-layer";
import { TECHNICIANS_REFRESH_EVENT } from "../hooks/use-realtime-sync";
import {
  canUserOptInAboveRole,
  PERMISSION_UI_GROUPS,
  PERMISSIONS_CATALOG,
  syncConsolidatedPermissionRecord,
  VISIBLE_PERMISSIONS_CATALOG,
  WHOLESALE_COST_LEGACY_KEY,
  WHOLESALE_COST_PRIMARY_KEY,
  type EffectivePermissionsMap,
  type PermissionDefinition,
  type PermissionKey,
  type PermissionUiCategoryId,
} from "../../shared/permissions";
import type {
  AdminRoleRecord,
  AdminUserRecord,
  AdminUserSessionRecord,
  AuthStatusState,
  PartsBox,
} from "../types";
import { ConfirmDeleteModal } from "./confirm-delete-modal";

interface UsersRolesViewProps {
  embedded?: boolean;
  authStatus: AuthStatusState;
  onRequestAdminPin: () => void;
  onRefreshAuth: () => Promise<void>;
}

interface UserPermissionsPayload {
  user: {
    id: string;
    username: string;
    display_name: string;
    role_id: string;
    role_name: string;
  };
  rolePermissions: EffectivePermissionsMap;
  userOverrides: Record<string, boolean>;
  effectivePermissions: EffectivePermissionsMap;
}

const PERM_DEF_BY_KEY = new Map<PermissionKey, PermissionDefinition>(
  VISIBLE_PERMISSIONS_CATALOG.map((p) => [p.key, p]),
);

const RESOLVED_PERMISSION_GROUPS = PERMISSION_UI_GROUPS.map((group) => ({
  ...group,
  items: group.keys
    .map((key) => PERM_DEF_BY_KEY.get(key))
    .filter((item): item is PermissionDefinition => Boolean(item)),
}));

function formatRelativeDate(iso: string | null | undefined): string {
  if (!iso) return "Never";
  const d = new Date(iso.includes("T") ? iso : `${iso.replace(" ", "T")}Z`);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

function summarizeUserAgent(ua: string): string {
  if (!ua) return "Unknown device";
  const isMobile = /Mobile|Android|iPhone|iPad/i.test(ua);
  const browser = /Edg\//i.test(ua)
    ? "Edge"
    : /Chrome\//i.test(ua)
      ? "Chrome"
      : /Firefox\//i.test(ua)
        ? "Firefox"
        : /Safari\//i.test(ua)
          ? "Safari"
          : "HTTP Client";
  const os = /iPhone|iPad/i.test(ua)
    ? "iOS"
    : /Android/i.test(ua)
      ? "Android"
      : /Mac OS X/i.test(ua)
        ? "macOS"
        : /Windows/i.test(ua)
          ? "Windows"
          : /Linux/i.test(ua)
            ? "Linux"
            : "Device";
  return `${browser} on ${os}${isMobile ? " (Mobile)" : ""}`;
}

export function UsersRolesView({
  embedded = false,
  authStatus,
  onRequestAdminPin,
  onRefreshAuth,
}: UsersRolesViewProps) {
  const { technicianLookup, refreshTechnicians, hasPermission, setError } = useApp();
  const [subTab, setSubTab] = useState<"users" | "roles">("users");
  const [loading, setLoading] = useState(false);
  const [roles, setRoles] = useState<AdminRoleRecord[]>([]);
  const [users, setUsers] = useState<AdminUserRecord[]>([]);
  const [seatLimits, setSeatLimits] = useState<{
    activeUsers: number;
    maxUsers: number;
    activeAdmins: number;
    maxAdminUsers: number;
  } | null>(null);
  const [boxes, setBoxes] = useState<PartsBox[]>([]);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [localError, setLocalError] = useState<string | null>(null);
  const [userModalError, setUserModalError] = useState<string | null>(null);

  // Selected role in Roles tab
  const [selectedRoleId, setSelectedRoleId] = useState<string | null>(null);
  const [roleDraftName, setRoleDraftName] = useState("");
  const [roleDraftDesc, setRoleDraftDesc] = useState("");
  const [roleDraftDefaultOffline, setRoleDraftDefaultOffline] = useState(false);
  const [roleDraftPerms, setRoleDraftPerms] = useState<EffectivePermissionsMap>({} as EffectivePermissionsMap);
  const [savingRole, setSavingRole] = useState(false);
  const [collapsedPermGroups, setCollapsedPermGroups] = useState<Record<PermissionUiCategoryId, boolean>>({
    navigation: false,
    dispatch_jobs: false,
    inventory_parts: false,
    billing_finance: false,
    admin_security: false,
  });

  // New / Clone Role modal
  const [showRoleModal, setShowRoleModal] = useState(false);
  const [newRoleName, setNewRoleName] = useState("");
  const [newRoleDesc, setNewRoleDesc] = useState("");
  const [cloneSourceId, setCloneSourceId] = useState<string>("");
  const [creatingRole, setCreatingRole] = useState(false);

  // Create / Edit User modal
  const [userModalOpen, setUserModalOpen] = useState(false);
  const [editingUser, setEditingUser] = useState<AdminUserRecord | null>(null);
  const [userForm, setUserForm] = useState({
    username: "",
    display_name: "",
    role_id: "",
    password: "",
    admin_pin: "",
    technician_id: "",
    assigned_box_id: "",
    email: "",
    phone: "",
    color: "#16a34a",
    is_active: true,
  });
  const [savingUser, setSavingUser] = useState(false);

  // Per-User Permission Override modal
  const [overrideTarget, setOverrideTarget] = useState<AdminUserRecord | null>(null);
  const [overrideLoading, setOverrideLoading] = useState(false);
  const [overrideData, setOverrideData] = useState<UserPermissionsPayload | null>(null);
  const [overrideDraft, setOverrideDraft] = useState<Record<string, boolean>>({});
  const [savingOverrides, setSavingOverrides] = useState(false);

  // Active Sessions modal
  const [sessionsTarget, setSessionsTarget] = useState<AdminUserRecord | null>(null);
  const [sessionsList, setSessionsList] = useState<AdminUserSessionRecord[]>([]);
  const [sessionsLoading, setSessionsLoading] = useState(false);

  // One-click Admin Password Reset (PIN confirmation + one-time temp password display)
  const [resetFlowTarget, setResetFlowTarget] = useState<AdminUserRecord | null>(null);
  const [resetPinInput, setResetPinInput] = useState("");
  const [resetBusy, setResetBusy] = useState(false);
  const [resetError, setResetError] = useState<string | null>(null);
  const [generatedTempPassword, setGeneratedTempPassword] = useState<string | null>(null);
  const [copiedTempPassword, setCopiedTempPassword] = useState(false);

  // PIN-gated Admin Reset 2FA
  const [reset2faTarget, setReset2faTarget] = useState<AdminUserRecord | null>(null);
  const [reset2faPinInput, setReset2faPinInput] = useState("");
  const [reset2faBusy, setReset2faBusy] = useState(false);
  const [reset2faError, setReset2faError] = useState<string | null>(null);

  // Delete confirmation modal
  const [pendingDelete, setPendingDelete] = useState<
    | { kind: "role"; id: string; label: string }
    | { kind: "user"; id: string; label: string }
    | null
  >(null);
  const [deleting, setDeleting] = useState(false);

  useBackLayer({
    open: showRoleModal,
    id: "admin-role-modal",
    onClose: () => setShowRoleModal(false),
    disabled: creatingRole,
  });

  useBackLayer({
    open: userModalOpen,
    id: "admin-user-modal",
    onClose: () => setUserModalOpen(false),
    disabled: savingUser,
  });

  useBackLayer({
    open: Boolean(overrideTarget),
    id: "admin-user-override-modal",
    onClose: () => setOverrideTarget(null),
    disabled: savingOverrides,
  });

  useBackLayer({
    open: Boolean(sessionsTarget),
    id: "admin-user-sessions-modal",
    onClose: () => setSessionsTarget(null),
  });

  useBackLayer({
    open: Boolean(resetFlowTarget),
    id: "admin-user-reset-password-modal",
    disabled: resetBusy,
    onClose: () => {
      setResetFlowTarget(null);
      setResetPinInput("");
      setResetError(null);
      setGeneratedTempPassword(null);
      setCopiedTempPassword(false);
    },
  });

  useBackLayer({
    open: Boolean(reset2faTarget),
    id: "admin-user-reset-2fa-modal",
    disabled: reset2faBusy,
    onClose: () => {
      setReset2faTarget(null);
      setReset2faPinInput("");
      setReset2faError(null);
    },
  });

  const isAdmin = Boolean(authStatus.user?.isSystemAdmin) && hasPermission("action.users.manage");
  const isUnlocked = Boolean(authStatus.adminUnlocked);
  const adminUnlockedUntil =
    authStatus.adminUnlockedUntil ?? authStatus.expires_at ?? authStatus.user?.adminUnlockedUntil ?? null;
  const adminPinCountdown = useAdminPinCountdown(isUnlocked, adminUnlockedUntil, () => {
    void onRefreshAuth();
  });

  const selectedRole = useMemo(
    () => roles.find((r) => r.id === selectedRoleId) || roles[0] || null,
    [roles, selectedRoleId],
  );

  const syncRoleDraft = useCallback((role: AdminRoleRecord | null) => {
    if (!role) return;
    setRoleDraftName(role.name);
    setRoleDraftDesc(role.description || "");
    setRoleDraftDefaultOffline(Boolean(role.default_offline_storage));
    const nextPerms: EffectivePermissionsMap = { ...role.permissions };
    const wholesaleEnabled =
      nextPerms[WHOLESALE_COST_PRIMARY_KEY] === true ||
      nextPerms[WHOLESALE_COST_LEGACY_KEY] === true;
    nextPerms[WHOLESALE_COST_PRIMARY_KEY] = wholesaleEnabled;
    nextPerms[WHOLESALE_COST_LEGACY_KEY] = wholesaleEnabled;
    setRoleDraftPerms(nextPerms);
  }, []);

  const loadAdminData = useCallback(async () => {
    if (!isAdmin || !isUnlocked) return;
    setLoading(true);
    setLocalError(null);
    try {
      const [rolesRes, usersRes, boxesRes] = await Promise.all([
        api<{ roles: AdminRoleRecord[] }>("GET", "/api/admin/roles"),
        api<{
          users: AdminUserRecord[];
          seatLimits?: {
            activeUsers: number;
            maxUsers: number;
            activeAdmins: number;
            maxAdminUsers: number;
          };
        }>("GET", "/api/admin/users"),
        api<{ boxes: PartsBox[] }>("GET", "/api/parts-boxes").catch(() => ({ boxes: [] })),
      ]);
      const nextRoles = rolesRes.roles || [];
      setRoles(nextRoles);
      setUsers(usersRes.users || []);
      setSeatLimits(usersRes.seatLimits ?? null);
      setBoxes(boxesRes.boxes || []);
      setSelectedRoleId((prev) => {
        const match = nextRoles.find((r) => r.id === prev);
        const chosen = match || nextRoles[0] || null;
        if (chosen) syncRoleDraft(chosen);
        return chosen ? chosen.id : null;
      });
    } catch (err) {
      setLocalError((err as Error).message);
    } finally {
      setLoading(false);
    }
  }, [isAdmin, isUnlocked, syncRoleDraft]);

  useEffect(() => {
    void loadAdminData();
  }, [loadAdminData]);

  const allPermGroupsCollapsed = useMemo(
    () => RESOLVED_PERMISSION_GROUPS.every((g) => Boolean(collapsedPermGroups[g.id])),
    [collapsedPermGroups],
  );

  const togglePermGroup = (groupId: PermissionUiCategoryId) => {
    setCollapsedPermGroups((prev) => ({
      ...prev,
      [groupId]: !prev[groupId],
    }));
  };

  const toggleAllPermGroups = () => {
    const nextCollapsed = !allPermGroupsCollapsed;
    setCollapsedPermGroups({
      navigation: nextCollapsed,
      dispatch_jobs: nextCollapsed,
      inventory_parts: nextCollapsed,
      billing_finance: nextCollapsed,
      admin_security: nextCollapsed,
    });
  };

  const handleSelectRole = (role: AdminRoleRecord) => {
    setSelectedRoleId(role.id);
    syncRoleDraft(role);
    setStatusMessage(null);
    setLocalError(null);
  };

  const handleToggleRolePerm = (key: PermissionKey) => {
    if (!selectedRole) return;
    const isBuiltInAdmin = selectedRole.is_system && selectedRole.name.trim().toLowerCase() === "admin";
    if (isBuiltInAdmin && key === "action.users.manage") return;
    setRoleDraftPerms((prev) => {
      const nextVal = !prev[key];
      const next = { ...prev, [key]: nextVal };
      if (key === WHOLESALE_COST_PRIMARY_KEY || key === WHOLESALE_COST_LEGACY_KEY) {
        next[WHOLESALE_COST_PRIMARY_KEY] = nextVal;
        next[WHOLESALE_COST_LEGACY_KEY] = nextVal;
      }
      return next;
    });
  };

  const handleSaveRole = async () => {
    if (!selectedRole || savingRole) return;
    setSavingRole(true);
    setLocalError(null);
    setStatusMessage(null);
    try {
      await api("PUT", `/api/admin/roles/${selectedRole.id}`, {
        ...(!selectedRole.is_system ? { name: roleDraftName.trim() } : {}),
        description: roleDraftDesc.trim(),
        default_offline_storage: roleDraftDefaultOffline,
        permissions: syncConsolidatedPermissionRecord(roleDraftPerms),
      });
      await loadAdminData();
      await refreshTechnicians();
      window.dispatchEvent(new Event(TECHNICIANS_REFRESH_EVENT));
      await onRefreshAuth();
      setStatusMessage(`Saved permission matrix for "${selectedRole.name}".`);
    } catch (err) {
      setLocalError((err as Error).message);
    } finally {
      setSavingRole(false);
    }
  };

  const openCreateRoleModal = (cloneFrom?: AdminRoleRecord) => {
    setCloneSourceId(cloneFrom ? cloneFrom.id : "");
    setNewRoleName(cloneFrom ? `${cloneFrom.name} Copy` : "");
    setNewRoleDesc(cloneFrom ? `Cloned from ${cloneFrom.name}` : "");
    setShowRoleModal(true);
    setLocalError(null);
  };

  const handleCreateRole = async (e: Event) => {
    e.preventDefault();
    if (!newRoleName.trim() || creatingRole) return;
    setCreatingRole(true);
    setLocalError(null);
    try {
      const res = await api<{ role: AdminRoleRecord }>("POST", "/api/admin/roles", {
        name: newRoleName.trim(),
        description: newRoleDesc.trim(),
        clone_from_role_id: cloneSourceId || null,
      });
      setShowRoleModal(false);
      await loadAdminData();
      if (res.role?.id) {
        setSelectedRoleId(res.role.id);
        syncRoleDraft(res.role);
      }
      setStatusMessage(`Created custom role "${res.role.name}".`);
    } catch (err) {
      setLocalError((err as Error).message);
    } finally {
      setCreatingRole(false);
    }
  };

  const openNewUserModal = () => {
    const defaultRole =
      roles.find((r) => r.permissions["action.field_assignable"]) || roles[0] || null;
    setEditingUser(null);
    setUserForm({
      username: "",
      display_name: "",
      role_id: defaultRole?.id || "",
      password: "",
      admin_pin: "",
      technician_id: "",
      assigned_box_id: "",
      email: "",
      phone: "",
      color: "#16a34a",
      is_active: true,
    });
    setLocalError(null);
    setUserModalOpen(true);
  };

  const openEditUserModal = (user: AdminUserRecord) => {
    setEditingUser(user);
    setUserForm({
      username: user.username,
      display_name: user.display_name,
      role_id: user.role_id,
      password: "",
      admin_pin: "",
      technician_id: user.technician_id || "",
      assigned_box_id: user.assigned_box_id || "",
      email: user.email || user.technician_email || "",
      phone: user.technician_phone || "",
      color: user.technician_color || "#16a34a",
      is_active: user.is_active,
    });
    setLocalError(null);
    setUserModalOpen(true);
  };

  const selectedModalRole = roles.find((r) => r.id === userForm.role_id) || null;
  const selectedModalRoleLower = (selectedModalRole?.name || "").trim().toLowerCase();
  const selectedModalRoleIsAdmin = selectedModalRoleLower === "admin";
  const selectedModalRoleRequiresEmail =
    selectedModalRoleLower === "admin" ||
    selectedModalRoleLower === "owner" ||
    selectedModalRoleLower === "administrator";
  const showFieldProfileFields = Boolean(
    selectedModalRole?.permissions["action.field_assignable"] ||
      editingUser?.is_field_assignable ||
      userForm.technician_id,
  );

  const openResetPasswordPrompt = (target: AdminUserRecord) => {
    setResetFlowTarget(target);
    setResetPinInput("");
    setResetError(null);
    setGeneratedTempPassword(null);
    setCopiedTempPassword(false);
  };

  const closeResetPasswordPrompt = () => {
    if (resetBusy) return;
    setResetFlowTarget(null);
    setResetPinInput("");
    setResetError(null);
    setGeneratedTempPassword(null);
    setCopiedTempPassword(false);
  };

  const handleConfirmAdminPasswordReset = async (e: Event) => {
    e.preventDefault();
    if (!resetFlowTarget || resetBusy) return;
    const cleanedPin = resetPinInput.trim();
    if (cleanedPin.length < 4) {
      setResetError("Enter your Admin PIN (at least 4 characters) to authorize this password reset.");
      return;
    }
    setResetBusy(true);
    setResetError(null);
    try {
      await api("POST", "/api/auth/verify-admin-pin", { pin: cleanedPin });
      const res = await api<{ ok: boolean; tempPassword: string }>(
        "POST",
        `/api/admin/users/${resetFlowTarget.id}/reset-password`,
        {},
      );
      setGeneratedTempPassword(res.tempPassword);
      setResetPinInput("");
      await loadAdminData();
      await onRefreshAuth();
      setStatusMessage(
        `Reset password for @${resetFlowTarget.username}. Active sessions were revoked and a password change is required on next login.`,
      );
    } catch (err) {
      setResetError((err as Error).message || "Unable to reset password.");
    } finally {
      setResetBusy(false);
    }
  };

  const handleCopyTempPassword = async () => {
    if (!generatedTempPassword) return;
    try {
      await navigator.clipboard.writeText(generatedTempPassword);
      setCopiedTempPassword(true);
      setTimeout(() => setCopiedTempPassword(false), 2500);
    } catch {
      const textarea = document.createElement("textarea");
      textarea.value = generatedTempPassword;
      textarea.style.position = "fixed";
      textarea.style.opacity = "0";
      document.body.appendChild(textarea);
      textarea.select();
      document.execCommand("copy");
      document.body.removeChild(textarea);
      setCopiedTempPassword(true);
      setTimeout(() => setCopiedTempPassword(false), 2500);
    }
  };

  const openReset2faPrompt = (target: AdminUserRecord) => {
    setReset2faTarget(target);
    setReset2faPinInput("");
    setReset2faError(null);
  };

  const closeReset2faPrompt = () => {
    if (reset2faBusy) return;
    setReset2faTarget(null);
    setReset2faPinInput("");
    setReset2faError(null);
  };

  const handleConfirmAdminReset2fa = async (e: Event) => {
    e.preventDefault();
    if (!reset2faTarget || reset2faBusy) return;
    const cleanedPin = reset2faPinInput.trim();
    if (cleanedPin.length < 4) {
      setReset2faError("Enter your Admin PIN (at least 4 characters) to disable 2FA for this user.");
      return;
    }
    setReset2faBusy(true);
    setReset2faError(null);
    try {
      await api("POST", "/api/auth/verify-admin-pin", { pin: cleanedPin });
      await api("POST", `/api/admin/users/${reset2faTarget.id}/reset-2fa`, {});
      const targetName = reset2faTarget.username;
      setReset2faTarget(null);
      setReset2faPinInput("");
      setEditingUser((prev) =>
        prev && prev.id === reset2faTarget.id ? { ...prev, totp_enabled: false, totp_enabled_at: null } : prev,
      );
      await loadAdminData();
      await onRefreshAuth();
      setStatusMessage(
        `Disabled Two-Factor Authentication for @${targetName} and revoked all active sessions.`,
      );
    } catch (err) {
      setReset2faError((err as Error).message || "Unable to reset 2FA.");
    } finally {
      setReset2faBusy(false);
    }
  };

  const handleSaveUser = async (e: Event) => {
    e.preventDefault();
    if (savingUser) return;
    const trimmedEmail = userForm.email.trim();
    if (selectedModalRoleRequiresEmail && !trimmedEmail) {
      const msg = `A valid email address is required for ${selectedModalRole?.name || "Admin"} accounts.`;
      setUserModalError(msg);
      setLocalError(msg);
      return;
    }
    setSavingUser(true);
    setUserModalError(null);
    setLocalError(null);
    setStatusMessage(null);
    try {
      const contactFields = showFieldProfileFields
        ? {
            phone: userForm.phone.trim(),
            color: userForm.color || "#16a34a",
          }
        : {};
      if (editingUser) {
        await api("PUT", `/api/admin/users/${editingUser.id}`, {
          display_name: userForm.display_name.trim(),
          email: trimmedEmail,
          role_id: userForm.role_id,
          ...(userForm.password.trim() ? { password: userForm.password } : {}),
          ...(selectedModalRoleIsAdmin && userForm.admin_pin.trim()
            ? { admin_pin: userForm.admin_pin.trim() }
            : {}),
          technician_id: userForm.technician_id || null,
          assigned_box_id: userForm.assigned_box_id || null,
          ...contactFields,
          is_active: userForm.is_active,
        });
        setStatusMessage(`Updated user @${editingUser.username}.`);
      } else {
        await api("POST", "/api/admin/users", {
          username: userForm.username.trim().toLowerCase(),
          display_name: userForm.display_name.trim(),
          email: trimmedEmail,
          role_id: userForm.role_id,
          password: userForm.password,
          ...(selectedModalRoleIsAdmin && userForm.admin_pin.trim()
            ? { admin_pin: userForm.admin_pin.trim() }
            : {}),
          technician_id: userForm.technician_id || null,
          assigned_box_id: userForm.assigned_box_id || null,
          ...contactFields,
          is_active: userForm.is_active,
        });
        setStatusMessage(`Created account @${userForm.username.trim().toLowerCase()}.`);
      }
      setUserModalOpen(false);
      setUserModalError(null);
      await loadAdminData();
      await refreshTechnicians();
      window.dispatchEvent(new Event(TECHNICIANS_REFRESH_EVENT));
      await onRefreshAuth();
    } catch (err) {
      const msg = (err as Error).message;
      setUserModalError(msg);
      setLocalError(msg);
    } finally {
      setSavingUser(false);
    }
  };

  const handleQuickToggleActive = async (user: AdminUserRecord) => {
    setLocalError(null);
    setStatusMessage(null);
    try {
      await api("PUT", `/api/admin/users/${user.id}`, { is_active: !user.is_active });
      await loadAdminData();
      await refreshTechnicians();
      window.dispatchEvent(new Event(TECHNICIANS_REFRESH_EVENT));
      setStatusMessage(
        !user.is_active
          ? `Reactivated @${user.username}.`
          : `Deactivated @${user.username} and revoked active sessions.`,
      );
    } catch (err) {
      setLocalError((err as Error).message);
    }
  };

  const openOverridesModal = async (user: AdminUserRecord) => {
    setOverrideTarget(user);
    setOverrideLoading(true);
    setOverrideData(null);
    setLocalError(null);
    try {
      const res = await api<UserPermissionsPayload>("GET", `/api/admin/users/${user.id}/permissions`);
      setOverrideData(res);
      const nextDraft: Record<string, boolean> = {};
      for (const perm of PERMISSIONS_CATALOG) {
        nextDraft[perm.key] = res.effectivePermissions[perm.key] === true;
      }
      setOverrideDraft(nextDraft);
    } catch (err) {
      setLocalError((err as Error).message);
      setOverrideTarget(null);
    } finally {
      setOverrideLoading(false);
    }
  };

  const handleSaveOverrides = async () => {
    if (!overrideTarget || !overrideData || savingOverrides) return;
    setSavingOverrides(true);
    setLocalError(null);
    try {
      const payload: Record<string, boolean> = {};
      for (const perm of VISIBLE_PERMISSIONS_CATALOG) {
        const roleAllows =
          perm.key === WHOLESALE_COST_PRIMARY_KEY
            ? overrideData.rolePermissions[WHOLESALE_COST_PRIMARY_KEY] === true ||
              overrideData.rolePermissions[WHOLESALE_COST_LEGACY_KEY] === true
            : overrideData.rolePermissions[perm.key] === true;
        if (roleAllows || canUserOptInAboveRole(perm.key)) {
          payload[perm.key] = Boolean(overrideDraft[perm.key]);
        }
      }
      await api("PUT", `/api/admin/users/${overrideTarget.id}/permissions`, {
        overrides: syncConsolidatedPermissionRecord(payload),
      });
      setOverrideTarget(null);
      await loadAdminData();
      await refreshTechnicians();
      window.dispatchEvent(new Event(TECHNICIANS_REFRESH_EVENT));
      await onRefreshAuth();
      setStatusMessage(`Updated per-user permission overrides for @${overrideTarget.username}.`);
    } catch (err) {
      setLocalError((err as Error).message);
    } finally {
      setSavingOverrides(false);
    }
  };

  const handleResetOverrides = async () => {
    if (!overrideTarget || savingOverrides) return;
    setSavingOverrides(true);
    setLocalError(null);
    try {
      const res = await api<UserPermissionsPayload>(
        "POST",
        `/api/admin/users/${overrideTarget.id}/permissions/reset`,
        {},
      );
      setOverrideData(res);
      const nextDraft: Record<string, boolean> = {};
      for (const perm of PERMISSIONS_CATALOG) {
        nextDraft[perm.key] = res.effectivePermissions[perm.key] === true;
      }
      setOverrideDraft(nextDraft);
      await loadAdminData();
      await refreshTechnicians();
      window.dispatchEvent(new Event(TECHNICIANS_REFRESH_EVENT));
      await onRefreshAuth();
      setStatusMessage(`Reset @${overrideTarget.username} to "${res.user.role_name}" role defaults.`);
    } catch (err) {
      setLocalError((err as Error).message);
    } finally {
      setSavingOverrides(false);
    }
  };

  const openSessionsModal = async (user: AdminUserRecord) => {
    setSessionsTarget(user);
    setSessionsLoading(true);
    setSessionsList([]);
    setLocalError(null);
    try {
      const res = await api<{ sessions: AdminUserSessionRecord[] }>(
        "GET",
        `/api/admin/users/${user.id}/sessions`,
      );
      setSessionsList(res.sessions || []);
    } catch (err) {
      setLocalError((err as Error).message);
      setSessionsTarget(null);
    } finally {
      setSessionsLoading(false);
    }
  };

  const [revokingAdminSessionId, setRevokingAdminSessionId] = useState<string | null>(null);
  const [revokingAllAdminSessions, setRevokingAllAdminSessions] = useState(false);

  const handleRevokeSession = async (sessionId: string) => {
    if (!sessionsTarget || revokingAdminSessionId || revokingAllAdminSessions) return;
    setRevokingAdminSessionId(sessionId);
    try {
      await api("DELETE", `/api/admin/sessions/${sessionId}`);
      setSessionsList((prev) => prev.filter((s) => s.id !== sessionId));
      await loadAdminData();
      setStatusMessage(`Revoked device session for @${sessionsTarget.username}.`);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setRevokingAdminSessionId(null);
    }
  };

  const handleRevokeAllSessions = async () => {
    if (!sessionsTarget || revokingAllAdminSessions || revokingAdminSessionId) return;
    setRevokingAllAdminSessions(true);
    try {
      await api("DELETE", `/api/admin/users/${sessionsTarget.id}/sessions`);
      setSessionsList([]);
      await loadAdminData();
      setStatusMessage(`Signed out all devices for @${sessionsTarget.username}.`);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setRevokingAllAdminSessions(false);
    }
  };

  const handleConfirmDelete = async () => {
    if (!pendingDelete || deleting) return;
    setDeleting(true);
    setLocalError(null);
    try {
      if (pendingDelete.kind === "role") {
        await api("DELETE", `/api/admin/roles/${pendingDelete.id}`);
        setStatusMessage(`Deleted custom role "${pendingDelete.label}".`);
      } else {
        await api("DELETE", `/api/admin/users/${pendingDelete.id}`);
        setStatusMessage(`Deleted user "${pendingDelete.label}".`);
      }
      setPendingDelete(null);
      await loadAdminData();
      await refreshTechnicians();
      window.dispatchEvent(new Event(TECHNICIANS_REFRESH_EVENT));
    } catch (err) {
      setLocalError((err as Error).message);
      setPendingDelete(null);
    } finally {
      setDeleting(false);
    }
  };

  if (!isAdmin) {
    return (
      <div class={embedded ? "" : "page"}>
        <div class="empty-state">
          <ShieldAlert size={36} />
          <h2>Administrator Access Required</h2>
          <p>Only active Administrators can manage user accounts, role presets, and permission overrides.</p>
        </div>
      </div>
    );
  }

  if (!isUnlocked) {
    return (
      <div class={embedded ? "" : "page"}>
        <div class="sudo-gate-card">
          <div class="sudo-gate-icon">
            <Lock size={24} />
          </div>
          <h2>Admin Step-Up PIN Required</h2>
          <p class="text-muted">
            User management, role permission toggles, and device session revocation are protected by Admin Sudo Mode.
            Verify your Admin PIN to unlock access for 20 minutes (sliding while active).
          </p>
          <button type="button" class="btn btn-primary" onClick={onRequestAdminPin}>
            <KeyRound size={15} /> Unlock with Admin PIN
          </button>
        </div>
      </div>
    );
  }

  const isSelectedBuiltInAdmin =
    Boolean(selectedRole?.is_system) && selectedRole?.name.trim().toLowerCase() === "admin";

  return (
    <div class={embedded ? "users-roles-embedded" : "page users-roles-page"}>
      {!embedded && (
        <div class="page-header">
          <div>
            <h1>Users &amp; Roles</h1>
            <p class="text-muted">
              Manage staff accounts, role permission ceilings, per-user overrides, and active 30-day device sessions.
            </p>
          </div>
          <div class="page-header-right">
            <span class="sudo-active-pill tabular-nums" title={adminPinCountdown.tooltip}>
              <Unlock size={13} /> {adminPinCountdown.badgeLabel}
            </span>
          </div>
        </div>
      )}

      <div class="users-roles-toolbar">
        <div class="segmented-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={subTab === "users"}
            class={`segmented-tab${subTab === "users" ? " active" : ""}`}
            onClick={() => setSubTab("users")}
          >
            <Users size={15} /> User Accounts ({users.length})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={subTab === "roles"}
            class={`segmented-tab${subTab === "roles" ? " active" : ""}`}
            onClick={() => setSubTab("roles")}
          >
            <ShieldCheck size={15} /> Roles &amp; Permission Matrix ({roles.length})
          </button>
        </div>

        <div class="action-btns">
          {subTab === "users" ? (
            <>
              {seatLimits && seatLimits.maxUsers > 0 && (
                <span
                  class="text-muted"
                  style={{ fontSize: "12.5px", fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap" }}
                >
                  {seatLimits.activeUsers} / {seatLimits.maxUsers} active seats
                </span>
              )}
              <button
                type="button"
                class="btn btn-primary btn-sm"
                onClick={() => {
                  setUserModalError(null);
                  openNewUserModal();
                }}
              >
                <UserPlus size={14} /> Add User
              </button>
            </>
          ) : (
            <button type="button" class="btn btn-primary btn-sm" onClick={() => openCreateRoleModal()}>
              <Plus size={14} /> New Role
            </button>
          )}
        </div>
      </div>

      {statusMessage && (
        <div class="settings-saved-banner" role="status">
          <CheckCircle2 size={16} />
          <span>{statusMessage}</span>
        </div>
      )}

      {localError && (
        <div class="login-error" role="alert" style={{ marginBottom: "14px" }}>
          <ShieldAlert size={15} />
          <span>{localError}</span>
        </div>
      )}

      {loading ? (
        <div class="loading-text">Loading users and role permissions...</div>
      ) : subTab === "users" ? (
        <div class="table-wrap users-accounts-table-wrap">
          <table class="data-table users-accounts-table">
            <thead>
              <tr>
                <th>User</th>
                <th>Role</th>
                <th>Technician / Parts Box</th>
                <th>2FA</th>
                <th>Status</th>
                <th>Overrides</th>
                <th>Devices</th>
                <th>Last Login</th>
                <th class="text-right">Actions</th>
              </tr>
            </thead>
            <tbody>
              {users.map((u) => {
                const isSelf = authStatus.user?.userId === u.id;
                const historicalCount = Number(u.historical_record_count ?? 0);
                const hasHistory = historicalCount > 0;
                return (
                  <tr key={u.id} class={!u.is_active ? "row-muted" : ""}>
                    <td>
                      <div class="user-cell-name">
                        <strong>{u.display_name}</strong>
                        {isSelf && <span class="badge badge-info">You</span>}
                        {u.must_change_password && (
                          <span class="badge badge-warning" title="User must change password on next sign-in">
                            Password Reset Pending
                          </span>
                        )}
                      </div>
                      <div class="mono-num text-muted" style={{ fontSize: "12px" }}>
                        @{u.username}
                        {u.email ? ` · ${u.email}` : ""}
                      </div>
                    </td>
                    <td>
                      <span
                        class={`role-pill ${
                          u.is_system_admin
                            ? "role-pill-admin"
                            : u.is_field_assignable
                              ? "role-pill-tech"
                              : "role-pill-default"
                        }`}
                      >
                        <Shield size={12} /> {u.role_name}
                      </span>
                    </td>
                    <td>
                      <div style={{ fontSize: "12.5px" }}>
                        {u.technician_name ? (
                          <div>
                            Tech: {u.technician_name}
                            {u.is_field_assignable && (
                              <span class="badge badge-success" style={{ marginLeft: "6px" }}>
                                Assignable
                              </span>
                            )}
                          </div>
                        ) : u.is_field_assignable ? (
                          <span class="badge badge-success">Assignable</span>
                        ) : null}
                        {u.assigned_box_identifier ? (
                          <div class="mono-num text-muted">Box: {u.assigned_box_identifier}</div>
                        ) : null}
                        {!u.technician_name && !u.is_field_assignable && !u.assigned_box_identifier && (
                          <span class="text-muted">—</span>
                        )}
                      </div>
                    </td>
                    <td>
                      {u.totp_enabled ? (
                        <span class="badge badge-success" title="Two-Factor Authentication (TOTP) enabled">
                          Enabled
                        </span>
                      ) : (
                        <span class="badge" style={{ opacity: 0.7 }} title="Two-Factor Authentication not enabled">
                          Off
                        </span>
                      )}
                    </td>
                    <td>
                      <button
                        type="button"
                        class={`status-toggle-pill ${u.is_active ? "is-on" : "is-off"}`}
                        disabled={isSelf && u.is_active}
                        onClick={() => void handleQuickToggleActive(u)}
                        title={
                          isSelf && u.is_active
                            ? "You cannot deactivate your own active account"
                            : u.is_active
                              ? "Click to deactivate account and revoke sessions"
                              : "Click to reactivate account"
                        }
                      >
                        {u.is_active ? "Active" : "Inactive"}
                      </button>
                    </td>
                    <td>
                      {u.override_count > 0 ? (
                        <span class="override-count-badge">
                          {u.override_count} {u.override_count === 1 ? "override" : "overrides"}
                        </span>
                      ) : (
                        <span class="text-muted" style={{ fontSize: "12.5px" }}>Role defaults</span>
                      )}
                    </td>
                    <td>
                      <button
                        type="button"
                        class="btn btn-sm"
                        onClick={() => void openSessionsModal(u)}
                        title="View and revoke active 30-day device sessions"
                      >
                        <MonitorSmartphone size={13} /> {u.active_session_count}
                      </button>
                    </td>
                    <td class="mono-num text-muted" style={{ fontSize: "12px" }}>
                      {formatRelativeDate(u.last_login_at)}
                    </td>
                    <td>
                      <div class="action-btns action-btns-end">
                        <button
                          type="button"
                          class="btn btn-sm"
                          onClick={() => void openOverridesModal(u)}
                          title="Configure per-user permission overrides"
                        >
                          <Sliders size={13} /> Permissions
                        </button>
                        <button
                          type="button"
                          class="btn-icon"
                          aria-label={`Edit ${u.display_name}`}
                          onClick={() => openEditUserModal(u)}
                        >
                          <Pencil size={14} />
                        </button>
                        {!isSelf && (
                          <button
                            type="button"
                            class="btn btn-sm"
                            onClick={() => void handleQuickToggleActive(u)}
                            title={
                              u.is_active
                                ? "Deactivate account and revoke all sessions while preserving history"
                                : "Reactivate account"
                            }
                          >
                            {u.is_active ? "Deactivate" : "Reactivate"}
                          </button>
                        )}
                        {!isSelf && (
                          <button
                            type="button"
                            class="btn-icon danger"
                            disabled={hasHistory}
                            aria-label={`Delete ${u.display_name}`}
                            title={
                              hasHistory
                                ? `Cannot permanently delete: ${historicalCount} linked historical record${historicalCount === 1 ? "" : "s"} found. Deactivate instead.`
                                : `Permanently delete ${u.display_name} (no linked historical records)`
                            }
                            onClick={() =>
                              setPendingDelete({
                                kind: "user",
                                id: u.id,
                                label: `${u.display_name} (@${u.username})`,
                              })
                            }
                          >
                            <Trash2 size={14} />
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : (
        <div class="roles-matrix-stack">
          <div class="role-selector-bar" role="tablist" aria-label="Select role to configure permissions">
            {roles.map((r) => {
              const active = selectedRole?.id === r.id;
              return (
                <button
                  key={r.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  class={`role-selector-pill${active ? " is-selected" : ""}`}
                  onClick={() => handleSelectRole(r)}
                >
                  <span class="role-selector-pill-name">{r.name}</span>
                  <span class="role-selector-pill-count mono-num">
                    {r.user_count}
                  </span>
                </button>
              );
            })}
          </div>

          {selectedRole && (
            <section class="role-matrix-panel">
              <div class="role-matrix-head">
                <div class="role-matrix-meta">
                  <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                    {selectedRole.is_system ? (
                      <h2 style={{ margin: 0 }}>{selectedRole.name}</h2>
                    ) : (
                      <input
                        type="text"
                        class="role-title-input"
                        value={roleDraftName}
                        onInput={(e) => setRoleDraftName((e.target as HTMLInputElement).value)}
                        maxLength={60}
                      />
                    )}
                    {selectedRole.is_system && <span class="role-system-tag">System Preset</span>}
                    <span class="text-muted mono-num" style={{ fontSize: "12px" }}>
                      {selectedRole.user_count} {selectedRole.user_count === 1 ? "user assigned" : "users assigned"}
                    </span>
                  </div>
                  <textarea
                    rows={2}
                    class="role-desc-input"
                    placeholder="Role description..."
                    value={roleDraftDesc}
                    onInput={(e) => setRoleDraftDesc((e.target as HTMLTextAreaElement).value)}
                    maxLength={240}
                  />
                </div>
                <div class="action-btns">
                  <button
                    type="button"
                    class="btn btn-sm"
                    onClick={() => openCreateRoleModal(selectedRole)}
                  >
                    <Copy size={13} /> Clone Role
                  </button>
                  {!selectedRole.is_system && (
                    <button
                      type="button"
                      class="btn btn-sm"
                      disabled={selectedRole.user_count > 0}
                      title={
                        selectedRole.user_count > 0
                          ? "Reassign users before deleting this role"
                          : "Delete custom role"
                      }
                      onClick={() =>
                        setPendingDelete({
                          kind: "role",
                          id: selectedRole.id,
                          label: selectedRole.name,
                        })
                      }
                    >
                      <Trash2 size={13} /> Delete
                    </button>
                  )}
                  <button
                    type="button"
                    class="btn btn-primary btn-sm"
                    disabled={savingRole}
                    onClick={() => void handleSaveRole()}
                  >
                    <Save size={14} /> {savingRole ? "Saving..." : "Save Matrix"}
                  </button>
                </div>
              </div>

              <div class="role-matrix-subbar" style={{ flexWrap: "wrap", gap: "12px" }}>
                <p class="role-ceiling-note" style={{ margin: 0, flex: "1 1 280px" }}>
                  Role permissions act as a strict ceiling: disabling a permission here immediately locks it OFF for
                  every user in this role, regardless of per-user settings.
                </p>
                <button
                  type="button"
                  class="btn btn-sm"
                  onClick={toggleAllPermGroups}
                  style={{ flexShrink: 0 }}
                >
                  {allPermGroupsCollapsed ? <ChevronDown size={13} /> : <ChevronUp size={13} />}
                  {allPermGroupsCollapsed ? "Expand All" : "Collapse All"}
                </button>
              </div>

              <label
                class="perm-toggle-row"
                style={{
                  marginBottom: "14px",
                  padding: "12px 14px",
                  border: "1px solid var(--border)",
                  borderRadius: "10px",
                  background: "var(--surface)",
                }}
              >
                <div class="perm-toggle-info">
                  <div class="perm-title-line">
                    <strong>Default Offline Storage</strong>
                  </div>
                  <span>
                    Automatically enable local schedule &amp; job packet caching for users with this role unless overridden on a specific device.
                  </span>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={roleDraftDefaultOffline}
                  aria-label="Default Offline Storage"
                  class={`perm-switch${roleDraftDefaultOffline ? " is-on" : ""}`}
                  onClick={() => setRoleDraftDefaultOffline((v) => !v)}
                >
                  <span class="perm-switch-thumb" />
                </button>
              </label>

              <div class="perm-accordion-grid">
                {RESOLVED_PERMISSION_GROUPS.map((group) => {
                  const collapsed = Boolean(collapsedPermGroups[group.id]);
                  const enabledCount = group.items.reduce((acc, perm) => {
                    const lockedOn = isSelectedBuiltInAdmin && perm.key === "action.users.manage";
                    return acc + (lockedOn || Boolean(roleDraftPerms[perm.key]) ? 1 : 0);
                  }, 0);
                  return (
                    <div
                      key={group.id}
                      class={`perm-group-card perm-accordion-card${collapsed ? " is-collapsed" : ""}`}
                    >
                      <button
                        type="button"
                        class="perm-accordion-trigger"
                        aria-expanded={!collapsed}
                        onClick={() => togglePermGroup(group.id)}
                      >
                        <div class="perm-accordion-heading">
                          <h3>{group.title}</h3>
                          <span class="perm-accordion-desc">{group.description}</span>
                        </div>
                        <div class="perm-accordion-meta">
                          <span class="perm-accordion-count mono-num">
                            {enabledCount} / {group.items.length}
                          </span>
                          {collapsed ? <ChevronDown size={15} /> : <ChevronUp size={15} />}
                        </div>
                      </button>

                      {!collapsed && (
                        <div class="perm-list">
                          {group.items.map((perm) => {
                            const lockedOn = isSelectedBuiltInAdmin && perm.key === "action.users.manage";
                            const enabled = lockedOn ? true : Boolean(roleDraftPerms[perm.key]);
                            return (
                              <label
                                key={perm.key}
                                class={`perm-toggle-row${lockedOn ? " is-locked" : ""}`}
                              >
                                <div class="perm-toggle-info">
                                  <div class="perm-title-line">
                                    <strong>{perm.label}</strong>
                                    {lockedOn && (
                                      <span class="perm-locked-badge">
                                        <Lock size={11} /> Locked ON for Admin
                                      </span>
                                    )}
                                  </div>
                                  <span>{perm.description}</span>
                                </div>
                                <button
                                  type="button"
                                  role="switch"
                                  aria-checked={enabled}
                                  disabled={lockedOn}
                                  class={`perm-switch${enabled ? " is-on" : ""}`}
                                  onClick={() => handleToggleRolePerm(perm.key)}
                                >
                                  <span class="perm-switch-thumb" />
                                </button>
                              </label>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </section>
          )}
        </div>
      )}

      {/* Create / Clone Role Modal */}
      {showRoleModal && (
        <div class="modal-backdrop" onClick={() => !creatingRole && setShowRoleModal(false)}>
          <div class="modal" onClick={(e) => e.stopPropagation()} style={{ maxWidth: "460px" }}>
            <div class="modal-header">
              <h3>{cloneSourceId ? "Clone Role Preset" : "Create Custom Role"}</h3>
              <button type="button" class="btn-icon" onClick={() => setShowRoleModal(false)}>
                <X size={16} />
              </button>
            </div>
            <form onSubmit={(e) => void handleCreateRole(e)} class="modal-body">
              <div class="form-group">
                <label htmlFor="new-role-name">Role Name</label>
                <input
                  id="new-role-name"
                  type="text"
                  required
                  minLength={2}
                  maxLength={60}
                  placeholder="e.g. Lead Tech, Office Billing"
                  value={newRoleName}
                  onInput={(e) => setNewRoleName((e.target as HTMLInputElement).value)}
                />
              </div>
              <div class="form-group">
                <label htmlFor="new-role-desc">Description</label>
                <input
                  id="new-role-desc"
                  type="text"
                  maxLength={240}
                  placeholder="Optional summary of responsibilities"
                  value={newRoleDesc}
                  onInput={(e) => setNewRoleDesc((e.target as HTMLInputElement).value)}
                />
              </div>
              <div class="form-group">
                <label htmlFor="new-role-clone">Start From Template (Optional)</label>
                <select
                  id="new-role-clone"
                  value={cloneSourceId}
                  onChange={(e) => setCloneSourceId((e.target as HTMLSelectElement).value)}
                >
                  <option value="">Start blank (all permissions OFF)</option>
                  {roles.map((r) => (
                    <option key={r.id} value={r.id}>
                      Clone from {r.name}
                    </option>
                  ))}
                </select>
              </div>
              <div class="modal-footer">
                <button type="button" class="btn" onClick={() => setShowRoleModal(false)}>
                  Cancel
                </button>
                <button type="submit" class="btn btn-primary" disabled={creatingRole || !newRoleName.trim()}>
                  {creatingRole ? "Creating..." : "Create Role"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Create / Edit User Modal */}
      {userModalOpen && (
        <div class="modal-backdrop" onClick={() => !savingUser && setUserModalOpen(false)}>
          <div class="modal" onClick={(e) => e.stopPropagation()} style={{ maxWidth: "520px" }}>
            <div class="modal-header">
              <h3>{editingUser ? `Edit @${editingUser.username}` : "Create User Account"}</h3>
              <button type="button" class="btn-icon" onClick={() => setUserModalOpen(false)}>
                <X size={16} />
              </button>
            </div>
            <form onSubmit={(e) => void handleSaveUser(e)} class="modal-body">
              {userModalError && (
                <div class="login-error" role="alert" style={{ marginBottom: "12px" }}>
                  <ShieldAlert size={15} />
                  <span>{userModalError}</span>
                </div>
              )}
              <div class="settings-form-grid">
                <div class="form-group">
                  <label htmlFor="u-username">Username</label>
                  <input
                    id="u-username"
                    type="text"
                    required
                    disabled={Boolean(editingUser)}
                    placeholder="e.g. mrodriguez"
                    value={userForm.username}
                    onInput={(e) =>
                      setUserForm({
                        ...userForm,
                        username: (e.target as HTMLInputElement).value.toLowerCase().replace(/[^a-z0-9._-]/g, ""),
                      })
                    }
                  />
                </div>
                <div class="form-group">
                  <label htmlFor="u-display-name">Display Name</label>
                  <input
                    id="u-display-name"
                    type="text"
                    required
                    placeholder="e.g. Marco Rodriguez"
                    value={userForm.display_name}
                    onInput={(e) =>
                      setUserForm({ ...userForm, display_name: (e.target as HTMLInputElement).value })
                    }
                  />
                </div>
              </div>

              <div class="form-group">
                <label htmlFor="u-email">
                  Email Address{" "}
                  {selectedModalRoleRequiresEmail ? (
                    <span style={{ color: "var(--danger)" }}>* (Required for {selectedModalRole?.name || "Admin"})</span>
                  ) : (
                    <span class="text-muted">(Optional — enables self-service password reset)</span>
                  )}
                </label>
                <input
                  id="u-email"
                  type="email"
                  required={selectedModalRoleRequiresEmail}
                  maxLength={160}
                  autoComplete="email"
                  placeholder={selectedModalRoleRequiresEmail ? "admin@company.com" : "tech@company.com (optional)"}
                  value={userForm.email}
                  onInput={(e) => setUserForm({ ...userForm, email: (e.target as HTMLInputElement).value })}
                />
              </div>

              <div class="settings-form-grid">
                <div class="form-group">
                  <label htmlFor="u-role">Role</label>
                  <select
                    id="u-role"
                    required
                    value={userForm.role_id}
                    onChange={(e) => setUserForm({ ...userForm, role_id: (e.target as HTMLSelectElement).value })}
                  >
                    {roles.map((r) => (
                      <option key={r.id} value={r.id}>
                        {r.name}
                      </option>
                    ))}
                  </select>
                </div>
                <div class="form-group">
                  <label htmlFor="u-password">
                    {editingUser ? "Set Specific Password (Optional)" : "Password"}
                  </label>
                  <input
                    id="u-password"
                    type="password"
                    required={!editingUser}
                    minLength={4}
                    autoComplete="new-password"
                    placeholder={editingUser ? "Leave blank to keep current" : "Minimum 4 characters"}
                    value={userForm.password}
                    onInput={(e) => setUserForm({ ...userForm, password: (e.target as HTMLInputElement).value })}
                  />
                </div>
              </div>

              {selectedModalRoleIsAdmin && (
                <div class="form-group">
                  <label htmlFor="u-admin-pin">
                    Admin Step-Up PIN {editingUser ? "(Optional to change)" : "(Defaults to 1234 if blank)"}
                  </label>
                  <input
                    id="u-admin-pin"
                    type="password"
                    inputMode="numeric"
                    minLength={4}
                    maxLength={16}
                    autoComplete="new-password"
                    placeholder="4–16 character Admin PIN"
                    value={userForm.admin_pin}
                    onInput={(e) => setUserForm({ ...userForm, admin_pin: (e.target as HTMLInputElement).value })}
                  />
                </div>
              )}

              <div class="settings-form-grid">
                <div class="form-group">
                  <label htmlFor="u-tech">Linked Technician Profile</label>
                  <select
                    id="u-tech"
                    value={userForm.technician_id}
                    onChange={(e) =>
                      setUserForm({ ...userForm, technician_id: (e.target as HTMLSelectElement).value })
                    }
                  >
                    <option value="">
                      {selectedModalRole?.permissions["action.field_assignable"]
                        ? "Auto-create / Sync Profile"
                        : "None"}
                    </option>
                    {editingUser?.technician_id &&
                      editingUser.technician_name &&
                      !technicianLookup.some((t) => t.id === editingUser.technician_id) && (
                        <option value={editingUser.technician_id}>
                          {editingUser.technician_name} (Inactive)
                        </option>
                      )}
                    {technicianLookup.map((t) => (
                      <option key={t.id} value={t.id}>
                        {t.name}
                      </option>
                    ))}
                  </select>
                </div>
                <div class="form-group">
                  <label htmlFor="u-box">Assigned Parts Box (BO-xxxx)</label>
                  <select
                    id="u-box"
                    value={userForm.assigned_box_id}
                    onChange={(e) =>
                      setUserForm({ ...userForm, assigned_box_id: (e.target as HTMLSelectElement).value })
                    }
                  >
                    <option value="">None</option>
                    {boxes.map((b) => (
                      <option key={b.id} value={b.id}>
                        {b.identifier} · {b.title || b.status}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              {showFieldProfileFields && (
                <div class="settings-form-grid">
                  <div class="form-group">
                    <label htmlFor="u-tech-phone">Field Phone (Optional)</label>
                    <input
                      id="u-tech-phone"
                      type="tel"
                      placeholder="(555) 234-5678"
                      value={userForm.phone}
                      onInput={(e) => setUserForm({ ...userForm, phone: (e.target as HTMLInputElement).value })}
                    />
                  </div>
                  <div class="form-group">
                    <label htmlFor="u-tech-color">Dispatch Color</label>
                    <input
                      id="u-tech-color"
                      type="color"
                      value={userForm.color || "#16a34a"}
                      onChange={(e) => setUserForm({ ...userForm, color: (e.target as HTMLInputElement).value })}
                      style={{ height: "38px", padding: "2px 4px" }}
                    />
                  </div>
                </div>
              )}

              <label class="checkbox-row" style={{ marginTop: "6px" }}>
                <input
                  type="checkbox"
                  checked={userForm.is_active}
                  onChange={(e) => setUserForm({ ...userForm, is_active: (e.target as HTMLInputElement).checked })}
                />
                <span>Account is active (unchecking immediately revokes active sessions)</span>
              </label>

              {editingUser && (
                <div
                  style={{
                    marginTop: "14px",
                    paddingTop: "12px",
                    borderTop: "1px solid var(--border)",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: "12px",
                    flexWrap: "wrap",
                  }}
                >
                  <div style={{ fontSize: "12.5px" }} class="text-muted">
                    {editingUser.id === authStatus.user?.userId
                      ? "To manage your own password or 2FA, use Account & Security in Settings."
                      : "Generate a one-time temporary password or rescue a locked-out user's Two-Factor Authentication."}
                  </div>
                  {editingUser.id !== authStatus.user?.userId && (
                    <div style={{ display: "flex", gap: "8px", flexWrap: "wrap" }}>
                      <button
                        type="button"
                        class="btn btn-sm"
                        onClick={() => openResetPasswordPrompt(editingUser)}
                      >
                        <KeyRound size={13} /> Reset Password
                      </button>
                      {editingUser.totp_enabled && (
                        <button
                          type="button"
                          class="btn btn-sm btn-danger"
                          onClick={() => openReset2faPrompt(editingUser)}
                        >
                          <ShieldOff size={13} /> Reset 2FA
                        </button>
                      )}
                    </div>
                  )}
                </div>
              )}

              <div class="modal-footer">
                <button type="button" class="btn" onClick={() => setUserModalOpen(false)}>
                  Cancel
                </button>
                <button type="submit" class="btn btn-primary" disabled={savingUser}>
                  <UserCheck size={14} /> {savingUser ? "Saving..." : editingUser ? "Save Changes" : "Create Account"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* PIN-Gated Admin Password Reset & One-Time Temporary Password Modal */}
      {resetFlowTarget && (
        <div class="modal-backdrop" onClick={closeResetPasswordPrompt}>
          <div
            class="modal"
            onClick={(e) => e.stopPropagation()}
            style={{ maxWidth: "460px" }}
            role="dialog"
            aria-modal="true"
            aria-labelledby="reset-pw-modal-title"
          >
            <div class="modal-header">
              <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                <KeyRound size={17} style={{ color: "var(--warning)" }} />
                <h3 id="reset-pw-modal-title">
                  {generatedTempPassword
                    ? `Temporary Password for @${resetFlowTarget.username}`
                    : `Reset Password for @${resetFlowTarget.username}`}
                </h3>
              </div>
              <button
                type="button"
                class="btn-icon"
                aria-label="Close"
                disabled={resetBusy}
                onClick={closeResetPasswordPrompt}
              >
                <X size={16} />
              </button>
            </div>

            {generatedTempPassword ? (
              <div class="modal-body">
                <p class="form-hint" style={{ marginTop: 0 }}>
                  Share this temporary password securely with <strong>{resetFlowTarget.display_name}</strong>. It will{" "}
                  <strong>only be shown once</strong>. All of their active sessions were signed out, and they will be
                  required to choose a new password immediately after signing in.
                </p>
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: "10px",
                    padding: "12px 14px",
                    borderRadius: "var(--radius-sm)",
                    border: "1px solid var(--border)",
                    background: "var(--surface-sunken)",
                    marginBottom: "14px",
                  }}
                >
                  <code
                    class="mono-num"
                    style={{ fontSize: "18px", fontWeight: 700, letterSpacing: "0.08em", userSelect: "all" }}
                  >
                    {generatedTempPassword}
                  </code>
                  <button type="button" class="btn btn-sm btn-primary" onClick={() => void handleCopyTempPassword()}>
                    {copiedTempPassword ? <Check size={14} /> : <Copy size={14} />}
                    {copiedTempPassword ? "Copied" : "Copy"}
                  </button>
                </div>
                <div class="modal-footer">
                  <button type="button" class="btn btn-primary" onClick={closeResetPasswordPrompt}>
                    Done
                  </button>
                </div>
              </div>
            ) : (
              <form onSubmit={(e) => void handleConfirmAdminPasswordReset(e)} class="modal-body">
                <p class="form-hint" style={{ marginTop: 0 }}>
                  This will replace <strong>{resetFlowTarget.display_name}</strong>&apos;s password with a random
                  12-character temporary password, revoke all active device sessions, and require them to set a new
                  password on next login.
                </p>
                {resetError && (
                  <div class="login-error" role="alert" style={{ marginBottom: "12px" }}>
                    <ShieldAlert size={15} />
                    <span>{resetError}</span>
                  </div>
                )}
                <div class="form-group">
                  <label htmlFor="reset-confirm-admin-pin">Confirm Admin PIN</label>
                  <input
                    id="reset-confirm-admin-pin"
                    type="password"
                    inputMode="numeric"
                    autoComplete="off"
                    autoFocus
                    required
                    minLength={4}
                    maxLength={16}
                    disabled={resetBusy}
                    placeholder="Enter your Admin PIN"
                    value={resetPinInput}
                    onInput={(e) => setResetPinInput((e.target as HTMLInputElement).value)}
                  />
                </div>
                <div class="modal-footer">
                  <button type="button" class="btn" disabled={resetBusy} onClick={closeResetPasswordPrompt}>
                    Cancel
                  </button>
                  <button
                    type="submit"
                    class="btn btn-primary"
                    disabled={resetBusy || resetPinInput.trim().length < 4}
                  >
                    <RotateCcw size={14} /> {resetBusy ? "Resetting..." : "Generate Temporary Password"}
                  </button>
                </div>
              </form>
            )}
          </div>
        </div>
      )}

      {/* PIN-Gated Admin Reset 2FA Modal */}
      {reset2faTarget && (
        <div class="modal-backdrop" onClick={closeReset2faPrompt}>
          <div
            class="modal"
            onClick={(e) => e.stopPropagation()}
            style={{ maxWidth: "460px" }}
            role="dialog"
            aria-modal="true"
            aria-labelledby="reset-2fa-modal-title"
          >
            <div class="modal-header">
              <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                <ShieldOff size={17} style={{ color: "var(--danger)" }} />
                <h3 id="reset-2fa-modal-title">Reset 2FA for @{reset2faTarget.username}</h3>
              </div>
              <button
                type="button"
                class="btn-icon"
                aria-label="Close"
                disabled={reset2faBusy}
                onClick={closeReset2faPrompt}
              >
                <X size={16} />
              </button>
            </div>
            <form onSubmit={(e) => void handleConfirmAdminReset2fa(e)} class="modal-body">
              <p class="form-hint" style={{ marginTop: 0 }}>
                This will disable Two-Factor Authentication for <strong>{reset2faTarget.display_name}</strong>, delete
                all of their backup recovery codes, revoke every active device session, and log the rescue in the
                Security Audit Log.
              </p>
              {reset2faError && (
                <div class="login-error" role="alert" style={{ marginBottom: "12px" }}>
                  <ShieldAlert size={15} />
                  <span>{reset2faError}</span>
                </div>
              )}
              <div class="form-group">
                <label htmlFor="reset-2fa-confirm-admin-pin">Confirm Admin PIN</label>
                <input
                  id="reset-2fa-confirm-admin-pin"
                  type="password"
                  inputMode="numeric"
                  autoComplete="off"
                  autoFocus
                  required
                  minLength={4}
                  maxLength={16}
                  disabled={reset2faBusy}
                  placeholder="Enter your Admin PIN"
                  value={reset2faPinInput}
                  onInput={(e) => setReset2faPinInput((e.target as HTMLInputElement).value)}
                />
              </div>
              <div class="modal-footer">
                <button type="button" class="btn" disabled={reset2faBusy} onClick={closeReset2faPrompt}>
                  Cancel
                </button>
                <button
                  type="submit"
                  class="btn btn-danger"
                  disabled={reset2faBusy || reset2faPinInput.trim().length < 4}
                >
                  <ShieldOff size={14} /> {reset2faBusy ? "Disabling 2FA..." : "Disable 2FA & Sign Out User"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Per-User Permission Overrides Modal */}
      {overrideTarget && (
        <div class="modal-backdrop" onClick={() => !savingOverrides && setOverrideTarget(null)}>
          <div
            class="modal modal-wide"
            onClick={(e) => e.stopPropagation()}
            style={{ maxWidth: "780px" }}
          >
            <div class="modal-header">
              <div>
                <h3>Per-User Permissions: {overrideTarget.display_name}</h3>
                <div class="text-muted" style={{ fontSize: "12.5px" }}>
                  @{overrideTarget.username} · Role: <strong>{overrideTarget.role_name}</strong>
                </div>
              </div>
              <button type="button" class="btn-icon" onClick={() => setOverrideTarget(null)}>
                <X size={16} />
              </button>
            </div>
            <div class="modal-body">
              <p class="role-ceiling-note">
                Toggle permissions per user relative to the <strong>{overrideTarget.role_name}</strong> role. Most
                permissions cannot exceed the role ceiling, while{" "}
                <strong>Assignable to jobs (Team & Fleet → Technicians)</strong> can be opted in per user even when disabled on
                their role.
              </p>

              {overrideLoading || !overrideData ? (
                <div class="loading-text">Loading permission overrides...</div>
              ) : (
                <div class="perm-groups-grid">
                  {RESOLVED_PERMISSION_GROUPS.map((group) => (
                    <div key={group.id} class="perm-group-card">
                      <h3>{group.title}</h3>
                      <div class="perm-list">
                        {group.items.map((perm) => {
                          const roleAllowed =
                            perm.key === WHOLESALE_COST_PRIMARY_KEY
                              ? overrideData.rolePermissions[WHOLESALE_COST_PRIMARY_KEY] === true ||
                                overrideData.rolePermissions[WHOLESALE_COST_LEGACY_KEY] === true
                              : overrideData.rolePermissions[perm.key] === true;
                          const allowOptIn = canUserOptInAboveRole(perm.key);
                          const canToggle = roleAllowed || allowOptIn;
                          const effectiveOn = canToggle && Boolean(overrideDraft[perm.key]);
                          const isUserRestricted = roleAllowed && !effectiveOn;
                          const isUserOptedIn = !roleAllowed && allowOptIn && effectiveOn;
                          return (
                            <label
                              key={perm.key}
                              class={`perm-toggle-row${!canToggle ? " is-locked" : ""}`}
                            >
                              <div class="perm-toggle-info">
                                <div class="perm-title-line">
                                  <strong>{perm.label}</strong>
                                  {!canToggle && (
                                    <span class="perm-locked-badge">
                                      <Lock size={11} /> Disabled by Role
                                    </span>
                                  )}
                                  {isUserOptedIn && (
                                    <span class="perm-optin-badge">Opted In (User Override)</span>
                                  )}
                                  {isUserRestricted && (
                                    <span class="perm-override-badge">User Override: Off</span>
                                  )}
                                </div>
                                <span>{perm.description}</span>
                              </div>
                              <button
                                type="button"
                                role="switch"
                                aria-checked={effectiveOn}
                                disabled={!canToggle}
                                class={`perm-switch${effectiveOn ? " is-on" : ""}`}
                                onClick={() =>
                                  canToggle &&
                                  setOverrideDraft((prev) => {
                                    const nextVal = !prev[perm.key];
                                    const next = { ...prev, [perm.key]: nextVal };
                                    if (perm.key === WHOLESALE_COST_PRIMARY_KEY) {
                                      next[WHOLESALE_COST_LEGACY_KEY] = nextVal;
                                    }
                                    return next;
                                  })
                                }
                              >
                                <span class="perm-switch-thumb" />
                              </button>
                            </label>
                          );
                        })}
                      </div>
                    </div>
                  ))}
                </div>
              )}

              <div class="modal-footer" style={{ justifyContent: "space-between" }}>
                <button
                  type="button"
                  class="btn btn-sm"
                  disabled={savingOverrides || overrideLoading}
                  onClick={() => void handleResetOverrides()}
                >
                  <RotateCcw size={13} /> Reset User to Role Defaults
                </button>
                <div class="action-btns">
                  <button type="button" class="btn" onClick={() => setOverrideTarget(null)}>
                    Cancel
                  </button>
                  <button
                    type="button"
                    class="btn btn-primary"
                    disabled={savingOverrides || overrideLoading}
                    onClick={() => void handleSaveOverrides()}
                  >
                    <Save size={14} /> {savingOverrides ? "Saving..." : "Save Overrides"}
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Active Sessions Modal */}
      {sessionsTarget && (
        <div class="modal-backdrop" onClick={() => setSessionsTarget(null)}>
          <div class="modal" onClick={(e) => e.stopPropagation()} style={{ maxWidth: "560px" }}>
            <div class="modal-header">
              <div>
                <h3>Active Sessions: {sessionsTarget.display_name}</h3>
                <div class="text-muted" style={{ fontSize: "12.5px" }}>
                  @{sessionsTarget.username} · 30-day persistent sessions
                </div>
              </div>
              <button type="button" class="btn-icon" onClick={() => setSessionsTarget(null)}>
                <X size={16} />
              </button>
            </div>
            <div class="modal-body">
              {sessionsLoading ? (
                <div class="loading-text">Loading active sessions...</div>
              ) : sessionsList.length === 0 ? (
                <p class="text-muted">No active device sessions for this user.</p>
              ) : (
                <div class="sessions-list">
                  {sessionsList.map((s) => (
                    <div key={s.id} class="session-item-row">
                      <div>
                        <div class="user-cell-name">
                          <strong>{summarizeUserAgent(s.user_agent)}</strong>
                          {s.is_current && <span class="badge badge-info">Current Device</span>}
                        </div>
                        <div class="text-muted mono-num" style={{ fontSize: "11.5px" }}>
                          IP {s.ip_address || "unknown"} · Signed in {formatRelativeDate(s.created_at)} · Expires{" "}
                          {formatRelativeDate(s.expires_at)}
                        </div>
                      </div>
                      <button
                        type="button"
                        class="btn btn-sm"
                        disabled={revokingAdminSessionId !== null || revokingAllAdminSessions}
                        onClick={() => void handleRevokeSession(s.id)}
                      >
                        {revokingAdminSessionId === s.id ? "Revoking..." : "Revoke"}
                      </button>
                    </div>
                  ))}
                </div>
              )}
              <div class="modal-footer" style={{ justifyContent: "space-between" }}>
                {sessionsList.length > 0 ? (
                  <button
                    type="button"
                    class="btn btn-danger btn-sm"
                    disabled={revokingAllAdminSessions || revokingAdminSessionId !== null}
                    onClick={() => void handleRevokeAllSessions()}
                  >
                    {revokingAllAdminSessions ? "Signing Out..." : "Sign Out All Devices"}
                  </button>
                ) : (
                  <span />
                )}
                <button type="button" class="btn" onClick={() => setSessionsTarget(null)}>
                  Close
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {pendingDelete && (
        <ConfirmDeleteModal
          title={pendingDelete.kind === "role" ? "Delete Custom Role" : "Delete User Account"}
          itemName={pendingDelete.label}
          description={
            pendingDelete.kind === "role"
              ? "This custom role and its permission matrix will be permanently removed."
              : "This user account and all of its active sessions will be permanently deleted."
          }
          confirmLabel="Delete"
          countdownSeconds={2}
          busy={deleting}
          onConfirm={handleConfirmDelete}
          onCancel={() => !deleting && setPendingDelete(null)}
        />
      )}
    </div>
  );
}
