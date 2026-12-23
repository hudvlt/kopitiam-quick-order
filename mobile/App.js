import { useCallback, useEffect, useRef, useState } from "react";
import {
  ActivityIndicator,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
} from "react-native";
import { StatusBar } from "expo-status-bar";

const API_URL = process.env.EXPO_PUBLIC_API_URL || "http://localhost:3000";
const REFRESH_MS = 5000;
const MAX_PER_ITEM = 20;
const PICKUP_TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

// Mirrors the server workflow: pending -> preparing -> ready -> collected.
const NEXT_STATUS = { pending: "preparing", preparing: "ready", ready: "collected" };
const STATUS_LABEL = {
  pending: "Pending",
  preparing: "Preparing",
  ready: "Ready for pickup",
  collected: "Collected",
  cancelled: "Cancelled",
};
const STATUS_COLOR = {
  pending: "#b45309",
  preparing: "#1d4ed8",
  ready: "#15803d",
  collected: "#6b7280",
  cancelled: "#b91c1c",
};

const rm = (cents) => `RM ${(cents / 100).toFixed(2)}`;

// One key per checkout attempt. If the network drops after the server took the
// order and the customer taps again, the server recognises the key and returns
// the same order instead of creating (and charging stock for) a duplicate.
const newCheckoutKey = () =>
  `chk-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

const pad = (n) => String(n).padStart(2, "0");
function timeIn(minutes) {
  const d = new Date(Date.now() + minutes * 60000);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

async function api(path, options = {}) {
  const { headers, ...rest } = options;
  let res;
  try {
    res = await fetch(`${API_URL}${path}`, {
      headers: { "Content-Type": "application/json", ...headers },
      ...rest,
    });
  } catch {
    const err = new Error("Cannot reach the server. Check your connection and the API address.");
    err.network = true;
    throw err;
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    let message = data.errors ? data.errors.join("\n") : data.error || `Error ${res.status}`;
    if (res.status === 503) message = "Ordering is temporarily unavailable. Retrying automatically...";
    const err = new Error(message);
    err.status = res.status;
    throw err;
  }
  return data;
}

export default function App() {
  const [tab, setTab] = useState("menu");
  const [menu, setMenu] = useState([]);
  const [orders, setOrders] = useState([]);
  const [cart, setCart] = useState({});
  const [pickup, setPickup] = useState("");
  const [operator, setOperator] = useState(false);
  const [loading, setLoading] = useState(true);
  const [offline, setOffline] = useState(null);
  const [notice, setNotice] = useState(null);
  const [submitting, setSubmitting] = useState(false);
  const checkoutKey = useRef(null);

  const refresh = useCallback(async () => {
    try {
      const [m, o] = await Promise.all([api("/menu"), api("/orders")]);
      setMenu(m);
      setOrders(o);
      setOffline(null);
      // Items can sell out while the customer is choosing: shrink the cart to what is left.
      setCart((c) => {
        let changed = false;
        const next = { ...c };
        for (const item of m) {
          const max = item.available ? Math.min(item.stock, MAX_PER_ITEM) : 0;
          if ((next[item.id] || 0) > max) {
            next[item.id] = max;
            changed = true;
          }
        }
        return changed ? next : c;
      });
    } catch (e) {
      setOffline(e.message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    refresh();
    const timer = setInterval(refresh, REFRESH_MS);
    return () => clearInterval(timer);
  }, [refresh]);

  const changeQty = (item, delta) => {
    checkoutKey.current = null; // a different cart is a different checkout
    setCart((c) => {
      const next = Math.max(0, Math.min(item.stock, MAX_PER_ITEM, (c[item.id] || 0) + delta));
      return { ...c, [item.id]: next };
    });
  };

  const total = menu.reduce((sum, i) => sum + i.price_cents * (cart[i.id] || 0), 0);
  const itemCount = Object.values(cart).reduce((a, b) => a + b, 0);

  const placeOrder = async () => {
    const items = Object.entries(cart)
      .filter(([, q]) => q > 0)
      .map(([id, q]) => ({ menu_id: Number(id), quantity: q }));
    if (items.length === 0) {
      setNotice({ type: "error", text: "Add at least one item to your order." });
      return;
    }
    if (!PICKUP_TIME.test(pickup)) {
      setNotice({ type: "error", text: "Invalid pickup time. Use HH:MM, for example 10:45." });
      return;
    }
    if (!checkoutKey.current) checkoutKey.current = newCheckoutKey();
    setSubmitting(true);
    try {
      const order = await api("/orders", {
        method: "POST",
        headers: { "Idempotency-Key": checkoutKey.current },
        body: JSON.stringify({ items, pickup_time: pickup }),
      });
      checkoutKey.current = null;
      setCart({});
      setNotice({
        type: "success",
        text: `Order #${order.id} confirmed: ${rm(order.total_cents)}, pickup at ${order.pickup_time}.`,
      });
      await refresh();
    } catch (e) {
      // Keep the key only for network errors: a retry is then the same checkout.
      if (!e.network) checkoutKey.current = null;
      if (e.status === 409) {
        setNotice({ type: "error", text: `${e.message}. The menu has been refreshed.` });
        await refresh();
      } else if (e.network) {
        setNotice({ type: "error", text: `${e.message} Tap "Place order" again to retry safely.` });
      } else {
        setNotice({ type: "error", text: e.message });
      }
    } finally {
      setSubmitting(false);
    }
  };

  const toggleAvailability = async (item) => {
    try {
      await api(`/menu/${item.id}/availability`, {
        method: "PATCH",
        body: JSON.stringify({ available: !item.available }),
      });
      await refresh();
    } catch (e) {
      setNotice({ type: "error", text: e.message });
    }
  };

  const updateStatus = async (order, status) => {
    try {
      await api(`/orders/${order.id}/status`, {
        method: "PATCH",
        body: JSON.stringify({ status }),
      });
      if (status === "cancelled") {
        setNotice({ type: "success", text: `Order #${order.id} cancelled, portions returned to stock.` });
      }
      await refresh();
    } catch (e) {
      setNotice({ type: "error", text: e.message });
    }
  };

  const activeOrders = orders.filter((o) => !["collected", "cancelled"].includes(o.status)).length;

  return (
    <View style={s.container}>
      <StatusBar style="dark" />

      <View style={s.header}>
        <Text style={s.title}>Kopitiam Quick-Order</Text>
        <View style={s.row}>
          <Text style={s.small}>Operator mode</Text>
          <Switch value={operator} onValueChange={setOperator} />
        </View>
      </View>

      {offline && <Text style={s.offline}>{offline}</Text>}

      <View style={s.tabs}>
        {[
          ["menu", "Menu"],
          ["orders", `Orders (${activeOrders} active)`],
        ].map(([key, label]) => (
          <Pressable
            key={key}
            style={[s.tab, tab === key && s.tabActive]}
            onPress={() => setTab(key)}
          >
            <Text style={[s.tabText, tab === key && s.tabTextActive]}>{label}</Text>
          </Pressable>
        ))}
      </View>

      {notice && (
        <Pressable onPress={() => setNotice(null)}>
          <Text style={[s.notice, notice.type === "success" ? s.noticeOk : s.noticeErr]}>
            {notice.text}
          </Text>
        </Pressable>
      )}

      {loading ? (
        <ActivityIndicator style={{ marginTop: 40 }} size="large" />
      ) : tab === "menu" ? (
        <>
          <ScrollView contentContainerStyle={s.list}>
            {menu.map((item) => {
              const soldOut = !item.available || item.stock <= 0;
              return (
                <View key={item.id} style={[s.card, soldOut && s.cardOff]}>
                  <View style={{ flex: 1 }}>
                    <Text style={s.itemName}>{item.name}</Text>
                    <Text style={s.small}>
                      {rm(item.price_cents)} · {item.stock} left
                    </Text>
                    {soldOut && (
                      <Text style={s.badge}>{item.available ? "SOLD OUT" : "NOT AVAILABLE"}</Text>
                    )}
                    {!soldOut && item.stock <= 3 && <Text style={s.lowStock}>Almost gone</Text>}
                  </View>
                  {operator && (
                    <View style={s.operatorToggle}>
                      <Text style={s.tiny}>{item.available ? "On menu" : "Off menu"}</Text>
                      <Switch
                        value={item.available}
                        onValueChange={() => toggleAvailability(item)}
                      />
                    </View>
                  )}
                  {!soldOut && (
                    <View style={s.qty}>
                      <Pressable style={s.qtyBtn} onPress={() => changeQty(item, -1)}>
                        <Text style={s.qtyBtnText}>−</Text>
                      </Pressable>
                      <Text style={s.qtyValue}>{cart[item.id] || 0}</Text>
                      <Pressable style={s.qtyBtn} onPress={() => changeQty(item, 1)}>
                        <Text style={s.qtyBtnText}>+</Text>
                      </Pressable>
                    </View>
                  )}
                </View>
              );
            })}
          </ScrollView>

          <View style={s.footer}>
            <View style={s.row}>
              <TextInput
                style={s.input}
                placeholder="Pickup HH:MM"
                value={pickup}
                onChangeText={setPickup}
                keyboardType="numbers-and-punctuation"
                maxLength={5}
              />
              {[15, 30].map((m) => (
                <Pressable key={m} style={s.chip} onPress={() => setPickup(timeIn(m))}>
                  <Text style={s.chipText}>+{m} min</Text>
                </Pressable>
              ))}
            </View>
            <Pressable
              style={[s.button, (submitting || itemCount === 0) && { opacity: 0.6 }]}
              onPress={placeOrder}
              disabled={submitting}
            >
              <Text style={s.buttonText}>
                {submitting
                  ? "Sending..."
                  : itemCount === 0
                    ? "Place order"
                    : `Place order · ${itemCount} item${itemCount > 1 ? "s" : ""} · ${rm(total)}`}
              </Text>
            </Pressable>
          </View>
        </>
      ) : (
        <ScrollView contentContainerStyle={s.list}>
          {orders.length === 0 && <Text style={s.small}>No orders yet.</Text>}
          {[...orders].reverse().map((o) => (
            <View key={o.id} style={s.card}>
              <View style={{ flex: 1 }}>
                <Text style={s.itemName}>Order #{o.id}</Text>
                {Array.isArray(o.items) && o.items.length > 0 && (
                  <Text style={s.lines}>
                    {o.items.map((l) => `${l.quantity}× ${l.name}`).join("  ·  ")}
                  </Text>
                )}
                <Text style={s.small}>
                  Pickup {o.pickup_time} · {rm(o.total_cents)}
                </Text>
                <Text style={[s.status, { color: STATUS_COLOR[o.status] }]}>
                  {STATUS_LABEL[o.status] || o.status}
                </Text>
              </View>
              {operator && (
                <View>
                  {NEXT_STATUS[o.status] && (
                    <Pressable
                      style={s.smallBtn}
                      onPress={() => updateStatus(o, NEXT_STATUS[o.status])}
                    >
                      <Text style={s.smallBtnText}>→ {STATUS_LABEL[NEXT_STATUS[o.status]]}</Text>
                    </Pressable>
                  )}
                  {o.status === "pending" && (
                    <Pressable
                      style={[s.smallBtn, s.smallBtnDanger]}
                      onPress={() => updateStatus(o, "cancelled")}
                    >
                      <Text style={s.smallBtnText}>Cancel</Text>
                    </Pressable>
                  )}
                </View>
              )}
            </View>
          ))}
        </ScrollView>
      )}
    </View>
  );
}

const s = StyleSheet.create({
  container: { flex: 1, backgroundColor: "#fdf8f1", paddingTop: Platform.OS === "ios" ? 56 : 40 },
  header: { paddingHorizontal: 16, paddingBottom: 8 },
  title: { fontSize: 22, fontWeight: "700", color: "#3b2a1a" },
  row: { flexDirection: "row", alignItems: "center", gap: 8, marginTop: 4 },
  small: { fontSize: 13, color: "#6b5b4b" },
  tiny: { fontSize: 11, color: "#6b5b4b", textAlign: "center" },
  lines: { fontSize: 14, color: "#3b2a1a", marginVertical: 2 },
  offline: { backgroundColor: "#fee2e2", color: "#991b1b", padding: 10, marginHorizontal: 16, borderRadius: 8 },
  tabs: { flexDirection: "row", marginHorizontal: 16, marginVertical: 8, gap: 8 },
  tab: { flex: 1, padding: 10, borderRadius: 8, backgroundColor: "#efe5d6", alignItems: "center" },
  tabActive: { backgroundColor: "#7c4a1e" },
  tabText: { color: "#3b2a1a", fontWeight: "600" },
  tabTextActive: { color: "#fff" },
  notice: { marginHorizontal: 16, marginBottom: 8, padding: 10, borderRadius: 8, overflow: "hidden" },
  noticeOk: { backgroundColor: "#dcfce7", color: "#166534" },
  noticeErr: { backgroundColor: "#fee2e2", color: "#991b1b" },
  list: { padding: 16, gap: 10 },
  card: {
    flexDirection: "row", alignItems: "center", gap: 10, backgroundColor: "#fff",
    padding: 12, borderRadius: 12, borderWidth: 1, borderColor: "#eadfce",
  },
  cardOff: { opacity: 0.55 },
  itemName: { fontSize: 17, fontWeight: "600", color: "#3b2a1a" },
  badge: { marginTop: 4, color: "#b91c1c", fontWeight: "700", fontSize: 12 },
  lowStock: { marginTop: 4, color: "#b45309", fontWeight: "600", fontSize: 12 },
  operatorToggle: { alignItems: "center" },
  qty: { flexDirection: "row", alignItems: "center", gap: 10 },
  qtyBtn: { width: 34, height: 34, borderRadius: 17, backgroundColor: "#7c4a1e", alignItems: "center", justifyContent: "center" },
  qtyBtnText: { color: "#fff", fontSize: 20, lineHeight: 22 },
  qtyValue: { minWidth: 18, textAlign: "center", fontSize: 16, fontWeight: "600" },
  footer: { padding: 16, borderTopWidth: 1, borderTopColor: "#eadfce", backgroundColor: "#fff", paddingBottom: 28 },
  input: { flex: 1, minWidth: 0, borderWidth: 1, borderColor: "#d9c9b3", borderRadius: 8, padding: 10, fontSize: 16 },
  chip: { paddingVertical: 10, paddingHorizontal: 12, borderRadius: 8, backgroundColor: "#efe5d6" },
  chipText: { color: "#3b2a1a", fontWeight: "600" },
  button: { marginTop: 12, backgroundColor: "#7c4a1e", padding: 14, borderRadius: 10, alignItems: "center" },
  buttonText: { color: "#fff", fontSize: 17, fontWeight: "700" },
  status: { marginTop: 4, fontWeight: "700" },
  smallBtn: { backgroundColor: "#7c4a1e", paddingVertical: 8, paddingHorizontal: 10, borderRadius: 8, marginBottom: 6 },
  smallBtnDanger: { backgroundColor: "#b91c1c" },
  smallBtnText: { color: "#fff", fontWeight: "600", fontSize: 13 },
});
