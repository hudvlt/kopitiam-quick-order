import { useCallback, useEffect, useState } from "react";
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

const NEXT_STATUS = { pending: "preparing", preparing: "ready", ready: "collected" };
const STATUS_LABEL = {
  pending: "En attente",
  preparing: "En préparation",
  ready: "Prête",
  collected: "Récupérée",
  cancelled: "Annulée",
};
const STATUS_COLOR = {
  pending: "#b45309",
  preparing: "#1d4ed8",
  ready: "#15803d",
  collected: "#6b7280",
  cancelled: "#b91c1c",
};

const rm = (cents) => `RM ${(cents / 100).toFixed(2)}`;

async function api(path, options = {}) {
  let res;
  try {
    res = await fetch(`${API_URL}${path}`, {
      headers: { "Content-Type": "application/json" },
      ...options,
    });
  } catch (e) {
    throw new Error("Serveur injoignable. Vérifiez la connexion et l'adresse de l'API.");
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const message = data.errors ? data.errors.join("\n") : data.error || `Erreur ${res.status}`;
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

  const refresh = useCallback(async () => {
    try {
      const [m, o] = await Promise.all([api("/menu"), api("/orders")]);
      setMenu(m);
      setOrders(o);
      setOffline(null);
    } catch (e) {
      setOffline(e.message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    refresh();
    const timer = setInterval(refresh, 5000);
    return () => clearInterval(timer);
  }, [refresh]);

  const changeQty = (item, delta) =>
    setCart((c) => {
      const next = Math.max(0, Math.min(item.stock, 20, (c[item.id] || 0) + delta));
      return { ...c, [item.id]: next };
    });

  const total = menu.reduce((sum, i) => sum + i.price_cents * (cart[i.id] || 0), 0);

  const placeOrder = async () => {
    const items = Object.entries(cart)
      .filter(([, q]) => q > 0)
      .map(([id, q]) => ({ menu_id: Number(id), quantity: q }));
    if (items.length === 0) {
      setNotice({ type: "error", text: "Ajoutez au moins un article." });
      return;
    }
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(pickup)) {
      setNotice({ type: "error", text: "Heure de retrait invalide. Format attendu : HH:MM (ex. 10:45)." });
      return;
    }
    setSubmitting(true);
    try {
      const order = await api("/orders", {
        method: "POST",
        body: JSON.stringify({ items, pickup_time: pickup }),
      });
      setCart({});
      setNotice({
        type: "success",
        text: `Commande #${order.id} confirmée : ${rm(order.total_cents)}, retrait à ${order.pickup_time}.`,
      });
      await refresh();
    } catch (e) {
      if (e.status === 409) {
        setNotice({
          type: "error",
          text: "Désolé, un article est épuisé ou n'a plus assez de stock. Le menu a été actualisé.",
        });
        await refresh();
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
      await refresh();
    } catch (e) {
      setNotice({ type: "error", text: e.message });
    }
  };

  return (
    <View style={s.container}>
      <StatusBar style="dark" />

      <View style={s.header}>
        <Text style={s.title}>Kopitiam Quick-Order</Text>
        <View style={s.row}>
          <Text style={s.small}>Mode opérateur</Text>
          <Switch value={operator} onValueChange={setOperator} />
        </View>
      </View>

      {offline && <Text style={s.offline}>{offline}</Text>}

      <View style={s.tabs}>
        {[
          ["menu", "Menu"],
          ["orders", `Commandes (${orders.length})`],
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
                      {rm(item.price_cents)} · stock : {item.stock}
                    </Text>
                    {soldOut && <Text style={s.badge}>ÉPUISÉ</Text>}
                  </View>
                  {operator && (
                    <Switch
                      value={item.available}
                      onValueChange={() => toggleAvailability(item)}
                    />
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
                placeholder="Retrait HH:MM"
                value={pickup}
                onChangeText={setPickup}
                keyboardType="numbers-and-punctuation"
                maxLength={5}
              />
              <Text style={s.total}>{rm(total)}</Text>
            </View>
            <Pressable
              style={[s.button, submitting && { opacity: 0.6 }]}
              onPress={placeOrder}
              disabled={submitting}
            >
              <Text style={s.buttonText}>
                {submitting ? "Envoi..." : "Commander"}
              </Text>
            </Pressable>
          </View>
        </>
      ) : (
        <ScrollView contentContainerStyle={s.list}>
          {orders.length === 0 && <Text style={s.small}>Aucune commande pour le moment.</Text>}
          {[...orders].reverse().map((o) => (
            <View key={o.id} style={s.card}>
              <View style={{ flex: 1 }}>
                <Text style={s.itemName}>Commande #{o.id}</Text>
                <Text style={s.small}>
                  Retrait {o.pickup_time} · {rm(o.total_cents)}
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
                      <Text style={s.smallBtnText}>Annuler</Text>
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
  qty: { flexDirection: "row", alignItems: "center", gap: 10 },
  qtyBtn: { width: 34, height: 34, borderRadius: 17, backgroundColor: "#7c4a1e", alignItems: "center", justifyContent: "center" },
  qtyBtnText: { color: "#fff", fontSize: 20, lineHeight: 22 },
  qtyValue: { minWidth: 18, textAlign: "center", fontSize: 16, fontWeight: "600" },
  footer: { padding: 16, borderTopWidth: 1, borderTopColor: "#eadfce", backgroundColor: "#fff", paddingBottom: 28 },
  input: { flex: 1, borderWidth: 1, borderColor: "#d9c9b3", borderRadius: 8, padding: 10, fontSize: 16 },
  total: { fontSize: 20, fontWeight: "700", color: "#3b2a1a" },
  button: { marginTop: 12, backgroundColor: "#7c4a1e", padding: 14, borderRadius: 10, alignItems: "center" },
  buttonText: { color: "#fff", fontSize: 17, fontWeight: "700" },
  status: { marginTop: 4, fontWeight: "700" },
  smallBtn: { backgroundColor: "#7c4a1e", paddingVertical: 8, paddingHorizontal: 10, borderRadius: 8, marginBottom: 6 },
  smallBtnDanger: { backgroundColor: "#b91c1c" },
  smallBtnText: { color: "#fff", fontWeight: "600", fontSize: 13 },
});
