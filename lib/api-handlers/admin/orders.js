const { db, FieldValue } = require('../_lib/firebaseAdmin');
const { sendSuccess, sendError, methodNotAllowed, sanitizeText } = require('../_lib/responseHelper');
const { requireSuperAdmin, writeAdminLog, tsToIso, fail } = require('./_shared');
const {
  canonicalStatusOf, driverIdOf, statusPatch, cleanupPatch, legacyOrderStatusOf
} = require('../shared/order-status');
const { releasePromoInTransaction } = require('../shared/promos');
// Lepas kuota kupon sekali saja di transaksi pembatalan (flag
// promoReleasedAt di order menjaga jalur batal lain tidak melepas lagi).
async function promoReleasePatch(tx, order) {
  if (!order || !order.promoId || !order.promoCollection ||
      order.promoReleasedAt) return {};
  await releasePromoInTransaction(tx, db, FieldValue, {
    promoCollection: order.promoCollection,
    promoId: order.promoId,
    discountAmount: order.discountAmount,
    discountBearer: order.discountBearer
  });
  return { promoReleasedAt: FieldValue.serverTimestamp() };
}


/**
 * GET  /api/admin/orders?status=searching_driver&limit=50 — daftar order terbaru (tanpa foto bukti bayar).
 * GET  /api/admin/orders?id=<orderId> — detail satu order untuk tangani order macet.
 * POST /api/admin/orders { orderId, action: 'cancel_order' | 'verify_payment' |
 *        'reject_payment' | 'reassign_driver', reason?, driverUid? }
 * Aksi tulis terbatas dan tercatat di admin_logs.
 *
 * Tugaskan ulang (reassign) hanya untuk order yang belum berjalan jauh
 * (searching_driver/driver_assigned/driver_arrived); saldo belum diselesaikan
 * sebelum order completed, jadi pemindahan driver tidak merusak saldo.
 * Driver tujuan divalidasi server: role driver, akun aktif, tidak berstatus
 * verifikasi pending/rejected, armada cocok, sedang online (users.isOnline
 * atau driver_profiles.isOnline), dan tidak sedang memegang order aktif lain.
 */
const KNOWN_STATUSES = [
  'waiting_resto', 'searching_driver', 'driver_assigned', 'driver_arrived',
  'shopping_in_progress', 'picked_up', 'on_the_way', 'completed', 'cancelled'
];

function mapOrder(doc) {
  const d = doc.data() || {};
  return {
    id: doc.id,
    orderCode: d.orderCode || '',
    serviceType: d.serviceType || '',
    serviceName: d.serviceName || '',
    // status kanonis; orderStatus hanya turunan respons, bukan simpanan.
    status: canonicalStatusOf(d),
    orderStatus: legacyOrderStatusOf(canonicalStatusOf(d), d),
    customerName: d.customerName || '',
    customerPhone: d.customerPhone || '',
    driverId: driverIdOf(d),
    driverName: d.driverName || (d.driverSnapshot && d.driverSnapshot.name) || '',
    storeName: d.storeName || '',
    pickupAddress: (d.pickup && d.pickup.address) || '',
    dropoffAddress: (d.dropoff && d.dropoff.address) || '',
    distanceKm: Number(d.distanceKm || 0),
    totalAmount: Number(d.totalAmount || d.finalGrandTotal || 0),
    paymentMethod: d.paymentMethod || '',
    paymentStatus: d.paymentStatus || '',
    hasReport: Boolean(d.hasReport),
    createdAt: tsToIso(d.createdAt),
    updatedAt: tsToIso(d.updatedAt)
  };
}

function isVehicleMatch(driverVehicle, serviceType) {
  const v = String(driverVehicle || 'motor').toLowerCase();
  // Driver mobil hanya ReangCar. Semua layanan lain
  // (ReangBike/ReangFood/ReangMart/ReangJastip/ReangExpress)
  // hanya driver motor.
  if (serviceType === 'reangcar') return v === 'mobil' || v === 'car';
  return v === 'motor' || v === 'bike';
}

function mapOrderDetail(doc) {
  const d = doc.data() || {};
  const base = mapOrder(doc);
  return {
    ...base,
    customerId: d.customerId || '',
    storeId: d.storeId || d.restoId || '',
    distanceKm: Number(d.distanceKm || 0),
    deliveryFee: Number(d.deliveryFee || 0),
    itemsSubtotal: Number(d.itemsSubtotal || 0),
    discountAmount: Number(d.discountAmount || 0),
    couponCode: d.couponCode || '',
    extraFeeTotal: Number(d.extraFeeTotal || 0),
    appCommissionAmount: d.appCommissionAmount != null ? Number(d.appCommissionAmount) : null,
    driverNetEarning: d.driverNetEarning != null ? Number(d.driverNetEarning) : null,
    notes: d.notes || '',
    recipientName: d.recipientName || '',
    recipientPhone: d.recipientPhone || '',
    packageType: d.packageType || '',
    resiNumber: d.resiNumber || '',
    items: Array.isArray(d.items) ? d.items.slice(0, 30).map((it) => ({
      name: it.name || '', qty: Number(it.qty || it.quantity || 1), price: Number(it.price || 0)
    })) : [],
    stops: Array.isArray(d.stops) ? d.stops.slice(0, 5).map((st) => ({
      storeName: st.storeName || '', address: st.address || '', status: st.status || ''
    })) : [],
    driverPhone: d.driverPhone || '',
    driverPlate: d.driverPlate || (d.driverSnapshot && d.driverSnapshot.plateNumber) || '',
    driverVehicle: d.driverVehicle || (d.driverSnapshot && d.driverSnapshot.vehicleType) || '',
    hasPaymentProof: Boolean(d.paymentProofUrl),
    cancelReason: d.cancelReason || '',
    cancelledBy: d.cancelledBy || '',
    reassignReason: d.reassignReason || '',
    previousDriverId: d.previousDriverId || '',
    timeline: {
      createdAt: tsToIso(d.createdAt),
      acceptedAt: tsToIso(d.acceptedAt),
      pickedUpAt: tsToIso(d.pickedUpAt),
      completedAt: tsToIso(d.completedAt),
      cancelledAt: tsToIso(d.cancelledAt),
      reassignedAt: tsToIso(d.reassignedAt),
      updatedAt: tsToIso(d.updatedAt)
    }
  };
}

module.exports = async function handler(req, res) {
  const authCtx = await requireSuperAdmin(req, res);
  if (!authCtx) return;

  try {
    if (req.method === 'GET') {
      const detailId = sanitizeText(req.query?.id || '', 80);
      if (detailId) {
        const detailSnap = await db.collection('orders').doc(detailId).get();
        if (!detailSnap.exists) return sendError(res, 'Pesanan tidak ditemukan.', 404, 'NOT_FOUND');
        const detail = mapOrderDetail(detailSnap);
        if (!detail.driverPhone && detail.driverId) {
          // Nomor driver dibaca dari users (khusus super admin), bukan
          // dari dokumen order yang bisa terbaca serializer lain.
          try {
            const du = await db.collection('users').doc(String(detail.driverId)).get();
            if (du.exists) detail.driverPhone = (du.data() || {}).phone || '';
          } catch (_) {}
        }
        return sendSuccess(res, { order: detail });
      }
      const status = sanitizeText(req.query?.status || '', 40);
      let limit = Number(req.query?.limit || 50);
      if (!Number.isFinite(limit)) limit = 50;
      limit = Math.max(1, Math.min(100, Math.floor(limit)));

      let snap;
      if (status && KNOWN_STATUSES.includes(status)) {
        snap = await db.collection('orders').where('status', '==', status).limit(limit).get();
      } else {
        snap = await db.collection('orders').orderBy('createdAt', 'desc').limit(limit).get();
      }
      const orders = snap.docs.map(mapOrder)
        .filter((o) => !(status && KNOWN_STATUSES.includes(status)) || o.status === status)
        .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
      return sendSuccess(res, { orders, count: orders.length });
    }

    if (req.method === 'POST') {
      const body = req.body || {};
      const orderId = sanitizeText(body.orderId || '', 80);
      const action = sanitizeText(body.action || '', 40);
      if (!orderId) return sendError(res, 'ID pesanan wajib diisi.', 400, 'BAD_REQUEST');

      const orderRef = db.collection('orders').doc(orderId);
      const snap = await orderRef.get();
      if (!snap.exists) return sendError(res, 'Pesanan tidak ditemukan.', 404, 'NOT_FOUND');
      const order = snap.data() || {};
      const label = order.orderCode || orderId;

      if (action === 'cancel_order') {
        if (!['waiting_resto', 'searching_driver', 'driver_assigned', 'driver_arrived']
          .includes(canonicalStatusOf(order))) {
          return sendError(res, 'Pesanan dengan status ini tidak bisa dibatalkan dari panel.', 400, 'CANNOT_CANCEL');
        }
        await db.runTransaction(async (tx) => {
          const freshSnap = await tx.get(orderRef);
          if (!freshSnap.exists) {
            const err = new Error('NOT_FOUND'); err.code = 'NOT_FOUND'; throw err;
          }
          const fresh = freshSnap.data() || {};
          if (!['waiting_resto', 'searching_driver', 'driver_assigned', 'driver_arrived']
            .includes(canonicalStatusOf(fresh))) {
            const err = new Error('CANNOT_CANCEL'); err.code = 'CANNOT_CANCEL'; throw err;
          }
          const promoPatch = await promoReleasePatch(tx, fresh);
          tx.update(orderRef, {
            ...statusPatch('cancelled', FieldValue, fresh),
            ...promoPatch,
            cancelReason: sanitizeText(body.reason || 'Dibatalkan oleh super admin', 200),
            cancelledBy: 'super_admin',
            cancelledAt: FieldValue.serverTimestamp(),
            updatedAt: FieldValue.serverTimestamp()
          });
        });
        await writeAdminLog(authCtx, 'order_cancel', 'order', orderId, `Batalkan order ${label}`);
        return sendSuccess(res, { orderId, status: 'cancelled' }, 'Pesanan dibatalkan.');
      }

      if (action === 'verify_payment' || action === 'reject_payment') {
        if (canonicalStatusOf(order) === 'cancelled') {
          return sendError(res, 'Pesanan sudah dibatalkan, bukti pembayaran tidak bisa disetujui/ditolak lagi. Refund lewat antrean refund.', 409, 'ORDER_CLOSED');
        }
        if (order.paymentStatus !== 'proof_uploaded') {
          return sendError(res, 'Bukti pembayaran pesanan ini tidak sedang menunggu verifikasi.', 400, 'NOT_PENDING');
        }
        const paymentStatus = action === 'verify_payment' ? 'paid_verified' : 'proof_rejected';
        await orderRef.update({
          ...cleanupPatch(order, FieldValue),
          paymentStatus,
          paymentVerifiedBy: authCtx.uid,
          paymentVerifiedAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp()
        });
        await writeAdminLog(
          authCtx,
          action === 'verify_payment' ? 'payment_verify' : 'payment_reject',
          'order',
          orderId,
          `${action === 'verify_payment' ? 'Setujui' : 'Tolak'} bukti pembayaran order ${label} (Rp ${Number(order.totalAmount || 0).toLocaleString('id-ID')})`
        );
        return sendSuccess(res, { orderId, paymentStatus }, 'Status pembayaran diperbarui.');
      }

      if (action === 'reassign_driver') {
        const driverUid = sanitizeText(body.driverUid || '', 80);
        const reason = sanitizeText(body.reason || '', 300);
        if (!driverUid) return sendError(res, 'Driver tujuan wajib dipilih.', 400, 'DRIVER_REQUIRED');
        if (!['searching_driver', 'driver_assigned', 'driver_arrived']
          .includes(canonicalStatusOf(order))) {
          return sendError(res, 'Order dengan status ini sudah berjalan jauh dan tidak bisa dipindah driver dari panel.', 400, 'CANNOT_REASSIGN');
        }
        if (driverIdOf(order) === driverUid) {
          return sendError(res, 'Order ini sudah dipegang driver tersebut.', 400, 'SAME_DRIVER');
        }

        const [driverUserSnap, driverProfileSnap, busySnap] = await Promise.all([
          db.collection('users').doc(driverUid).get(),
          db.collection('driver_profiles').doc(driverUid).get(),
          db.collection('orders')
            .where('driverId', '==', driverUid)
            .where('status', 'in', ['driver_assigned', 'driver_arrived', 'shopping_in_progress', 'on_the_way'])
            .limit(5)
            .get()
        ]);
        if (!driverUserSnap.exists) return sendError(res, 'Akun driver tujuan tidak ditemukan.', 404, 'DRIVER_NOT_FOUND');
        const driverUser = driverUserSnap.data() || {};
        const driverProfile = driverProfileSnap.exists ? (driverProfileSnap.data() || {}) : {};
        if (driverUser.role !== 'driver') {
          return sendError(res, 'Akun tujuan bukan driver.', 400, 'NOT_DRIVER');
        }
        if (driverUser.status === 'suspended' || driverUser.status === 'banned') {
          return sendError(res, 'Akun driver tujuan sedang dinonaktifkan.', 400, 'DRIVER_SUSPENDED');
        }
        if (['pending', 'rejected'].includes(driverUser.verificationStatus)) {
          return sendError(res, 'Driver tujuan belum terverifikasi. Verifikasi dulu di tab Mitra.', 400, 'DRIVER_NOT_VERIFIED');
        }
        const vehicleType = driverProfile.vehicleType || driverUser.vehicleType || '';
        if (!isVehicleMatch(vehicleType, order.serviceType)) {
          return sendError(res, 'Jenis armada driver tujuan tidak cocok dengan layanan order ini.', 400, 'VEHICLE_MISMATCH');
        }
        if (!driverUser.isOnline && !driverProfile.isOnline) {
          return sendError(res, 'Driver tujuan sedang offline. Minta driver mengaktifkan status online dulu.', 400, 'DRIVER_OFFLINE');
        }
        const busyOther = busySnap.docs.some((doc) => doc.id !== orderId);
        if (busyOther) {
          return sendError(res, 'Driver tujuan sedang memegang order aktif lain.', 409, 'DRIVER_BUSY');
        }

        const previousDriverId = driverIdOf(order) || '';
        await db.runTransaction(async (tx) => {
          const freshSnap = await tx.get(orderRef);
          if (!freshSnap.exists) {
            const err = new Error('NOT_FOUND'); err.code = 'NOT_FOUND'; throw err;
          }
          const fresh = freshSnap.data() || {};
          if (!['searching_driver', 'driver_assigned', 'driver_arrived']
            .includes(canonicalStatusOf(fresh))) {
            const err = new Error('CANNOT_REASSIGN'); err.code = 'CANNOT_REASSIGN'; throw err;
          }
          tx.update(orderRef, {
            ...statusPatch('driver_assigned', FieldValue, fresh),
            driverId: driverUid,
            driverName: driverUser.name || 'Mitra Driver ReangJek',
            // Nomor HP driver tidak ditulis ke dokumen order (bocor ke
            // serializer lain); super admin membacanya dari users.
            driverPhone: FieldValue.delete(),
            driverPlate: driverProfile.plateNumber || driverUser.plateNumber || '-',
            driverVehicle: vehicleType || 'MOTOR',
            driverSnapshot: {
              name: driverUser.name || 'Mitra ReangJek',
              plateNumber: driverProfile.plateNumber || driverUser.plateNumber || '-',
              vehicleType: vehicleType || 'MOTOR',
              vehicleModel: driverProfile.vehicleModel || driverUser.vehicleBrand || ''
            },
            acceptedAt: FieldValue.serverTimestamp(),
            previousDriverId,
            reassignReason: reason || 'Ditugaskan ulang oleh super admin',
            reassignedBy: authCtx.uid,
            reassignedAt: FieldValue.serverTimestamp(),
            updatedAt: FieldValue.serverTimestamp()
          });
        });

        await writeAdminLog(authCtx, 'order_reassign', 'order', orderId,
          `Tugaskan ulang order ${label} ke driver ${driverUser.name || driverUid}` +
          (previousDriverId ? ` (sebelumnya ${previousDriverId})` : '') +
          (reason ? `: ${reason}` : ''));
        return sendSuccess(res, { orderId, driverId: driverUid, status: 'driver_assigned' }, 'Order berhasil ditugaskan ke driver baru.');
      }

      return sendError(res, 'Aksi tidak dikenali.', 400, 'UNKNOWN_ACTION');
    }

    return methodNotAllowed(res, ['GET', 'POST']);
  } catch (err) {
    if (err && err.code === 'CANNOT_CANCEL') {
      return sendError(res, 'Status order berubah dan tidak bisa lagi dibatalkan dari panel.', 409, 'CANNOT_CANCEL');
    }
    if (err && err.code === 'CANNOT_REASSIGN') {
      return sendError(res, 'Status order berubah dan tidak bisa lagi dipindah driver.', 409, 'CANNOT_REASSIGN');
    }
    return fail(res, err, '[ADMIN_ORDERS_ERROR]');
  }
};
