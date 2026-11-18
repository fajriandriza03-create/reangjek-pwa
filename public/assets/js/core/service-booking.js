window.ReangBooking = {
  initMapBooking(cfg) {
    const state = {
      serviceType: cfg.serviceType,
      serviceName: cfg.serviceName,
      baseFare: cfg.baseFare,
      perKm: cfg.perKm,
      activePinMode: 'dropoff',
      pickup: { address: 'Alun-Alun Indramayu', lat: -6.3275, lng: 108.3249 },
      dropoff: { address: 'Simpang Lima Indramayu', lat: -6.3365, lng: 108.3210 },
      distanceKm: 2.0,
      totalAmount: cfg.baseFare + 2 * cfg.perKm,
      paymentMethod: 'cash',
      qrisProofDataUrl: ''
    };

    const map = L.map('bookingMap', { zoomControl: false, attributionControl: false }).setView([-6.3275, 108.3249], 14);
    L.tileLayer('https://mt1.google.com/vt/lyrs=m&x={x}&y={y}&z={z}', { maxZoom: 20, attribution: '' }).addTo(map);

    const pIcon = L.divIcon({
      html: '<div style="background:#047857;color:#fff;width:28px;height:28px;border-radius:50%;display:flex;align-items:center;justify-content:center;border:2px solid #fff;font-size:12px;"><i class="fas fa-circle-dot"></i></div>',
      className: '', iconSize: [28, 28], iconAnchor: [14, 14]
    });
    const dIcon = L.divIcon({
      html: '<div style="background:#dc2626;color:#fff;width:28px;height:28px;border-radius:50%;display:flex;align-items:center;justify-content:center;border:2px solid #fff;font-size:12px;"><i class="fas fa-location-dot"></i></div>',
      className: '', iconSize: [28, 28], iconAnchor: [14, 14]
    });

    const pMarker = L.marker([state.pickup.lat, state.pickup.lng], { icon: pIcon }).addTo(map).bindPopup('Titik Jemput / Toko');
    const dMarker = L.marker([state.dropoff.lat, state.dropoff.lng], { icon: dIcon }).addTo(map).bindPopup('Titik Tujuan');

    function calcFare() {
      const R = 6371;
      const dLat = ((state.dropoff.lat - state.pickup.lat) * Math.PI) / 180;
      const dLng = ((state.dropoff.lng - state.pickup.lng) * Math.PI) / 180;
      const a =
        Math.sin(dLat / 2) ** 2 +
        Math.cos((state.pickup.lat * Math.PI) / 180) *
          Math.cos((state.dropoff.lat * Math.PI) / 180) *
          Math.sin(dLng / 2) ** 2;
      const rawKm = R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
      state.distanceKm = Math.max(1.0, Number((rawKm * 1.25).toFixed(1)));
      const extraGoods = typeof cfg.getExtraSubtotal === 'function' ? Number(cfg.getExtraSubtotal() || 0) : 0;
      state.totalAmount = Math.round(state.baseFare + state.distanceKm * state.perKm + extraGoods);

      const distEl = document.getElementById('estDistanceText');
      const fareEl = document.getElementById('estFareText');
      if (distEl) distEl.textContent = `${state.distanceKm} km`;
      if (fareEl) fareEl.textContent = `Rp ${state.totalAmount.toLocaleString('id-ID')}`;
    }

    function setPinMode(mode) {
      state.activePinMode = mode;
      document.getElementById('btnModePickup')?.classList.toggle('active', mode === 'pickup');
      document.getElementById('btnModeDropoff')?.classList.toggle('active', mode === 'dropoff');
    }

    map.on('click', (e) => {
      const { lat, lng } = e.latlng;
      const label = `Pin Peta (${lat.toFixed(4)}, ${lng.toFixed(4)})`;
      if (state.activePinMode === 'pickup') {
        state.pickup = { address: label, lat, lng };
        pMarker.setLatLng([lat, lng]);
        const inp = document.getElementById('pickupInput');
        if (inp) inp.value = label;
      } else {
        state.dropoff = { address: label, lat, lng };
        dMarker.setLatLng([lat, lng]);
        const inp = document.getElementById('dropoffInput');
        if (inp) inp.value = label;
      }
      calcFare();
    });

    function useMyGps() {
      navigator.geolocation?.getCurrentPosition((pos) => {
        const lat = pos.coords.latitude;
        const lng = pos.coords.longitude;
        state.pickup = { address: 'Lokasi GPS Saya Saat Ini', lat, lng };
        pMarker.setLatLng([lat, lng]);
        map.setView([lat, lng], 15);
        const inp = document.getElementById('pickupInput');
        if (inp) inp.value = state.pickup.address;
        calcFare();
      });
    }

    function setPayment(method) {
      state.paymentMethod = method;
      document.getElementById('payCashBtn')?.classList.toggle('active', method === 'cash');
      document.getElementById('payQrisBtn')?.classList.toggle('active', method === 'qris');
      const qBox = document.getElementById('qrisUploadBox');
      if (qBox) qBox.style.display = method === 'qris' ? 'block' : 'none';
    }

    async function handleQrisFile(input) {
      const f = input.files && input.files[0];
      if (!f) return;
      try {
        state.qrisProofDataUrl = await window.ReangSafe.compressImageFile(f, 900, 0.78);
        const lbl = document.getElementById('qrisFileLabel');
        if (lbl) lbl.textContent = '✅ Bukti QRIS Siap Dikirim';
      } catch (err) {
        alert(err?.message || 'File foto ditolak.');
        input.value = '';
      }
    }

    async function submitOrder(extraPayload = {}) {
      const pAddr = document.getElementById('pickupInput')?.value.trim();
      const dAddr = document.getElementById('dropoffInput')?.value.trim();
      const phone = document.getElementById('custPhoneInput')?.value.trim() || '';
      const notes = document.getElementById('notesInput')?.value.trim() || '';

      if (!pAddr || !dAddr) {
        alert('Alamat jemput/toko dan alamat tujuan wajib diisi.');
        return;
      }
      if (state.paymentMethod === 'qris' && !state.qrisProofDataUrl) {
        alert('Unggah foto bukti pembayaran QRIS terlebih dahulu.');
        return;
      }

      const btn = document.getElementById('btnSubmitOrder');
      if (btn) {
        btn.disabled = true;
        btn.textContent = 'Mengirim ke Radar Driver...';
      }

      try {
        const res = await window.ReangApi.post('/api/customer/order-create', {
          serviceType: state.serviceType,
          pickup: { ...state.pickup, address: pAddr },
          dropoff: { ...state.dropoff, address: dAddr },
          distanceKm: state.distanceKm,
          totalAmount: state.totalAmount,
          customerPhone: phone,
          notes,
          paymentMethod: state.paymentMethod,
          paymentProofUrl: state.qrisProofDataUrl || null,
          ...extraPayload
        });
        const newId = res?.data?.orderId;
        if (newId) {
          window.location.href = `/customer/active-order.html?id=${encodeURIComponent(newId)}`;
        }
      } catch (err) {
        alert(err?.message || 'Gagal membuat pesanan.');
        if (btn) {
          btn.disabled = false;
          btn.textContent = 'Pesan Sekarang';
        }
      }
    }

    calcFare();
    return { state, setPinMode, useMyGps, setPayment, handleQrisFile, submitOrder, calcFare };
  }
};
