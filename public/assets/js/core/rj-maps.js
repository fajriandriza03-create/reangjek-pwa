/**
 * Engine Peta RJ-Maps (Hybrid OpenStreetMap + Google Maps Tile Proxy)
 * Wilayah Operasi: Kabupaten Indramayu
 */
(function () {
  const INDRAMAYU_CENTER = [-6.3264, 108.3200]; // Alun-Alun Indramayu
  const INDRAMAYU_BOUNDS = [
    [-6.6500, 107.8500],
    [-6.2000, 108.5500]
  ];

  function createPinIcon(type = 'pickup', emoji = '📍') {
    return L.divIcon({
      className: '',
      html: `<div class="rj-pin rj-pin-${type}"><span>${emoji}</span></div>`,
      iconSize: [30, 30],
      iconAnchor: [15, 30],
      popupAnchor: [0, -28]
    });
  }

  class RJMapEngine {
    constructor(containerId, options = {}) {
      this.container = document.getElementById(containerId);
      if (!this.container) {
        throw new Error(`Kontainer peta #${containerId} tidak ditemukan.`);
      }

      this.container.classList.add('rj-map-wrapper');
      if (options.tall) {
        this.container.classList.add('tall');
      }

      // Buat elemen kanvas Leaflet di dalam wrapper
      this.canvasEl = document.createElement('div');
      this.canvasEl.className = 'rj-map-canvas';
      this.container.innerHTML = '';
      this.container.appendChild(this.canvasEl);

      // Inisialisasi Leaflet tanpa atribusi default (diganti watermark RJ-Maps)
      this.map = L.map(this.canvasEl, {
        center: options.center || INDRAMAYU_CENTER,
        zoom: options.zoom || 14,
        minZoom: 10,
        maxZoom: 19,
        maxBounds: INDRAMAYU_BOUNDS,
        maxBoundsViscosity: 0.85,
        attributionControl: false,
        zoomControl: options.zoomControl !== false
      });

      // Layer 1: Jalan & Navigasi (OpenStreetMap)
      this.osmLayer = L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
        maxZoom: 19
      });

      // Layer 2: Satelit & Hybrid via Backend Proxy (/api/maps/tile) tanpa bocor API key
      this.hybridLayer = L.tileLayer('/api/maps/tile?z={z}&x={x}&y={y}&layer=hybrid', {
        maxZoom: 19
      });

      this.activeLayerMode = options.defaultLayer === 'hybrid' ? 'hybrid' : 'osm';
      if (this.activeLayerMode === 'hybrid') {
        this.hybridLayer.addTo(this.map);
      } else {
        this.osmLayer.addTo(this.map);
      }

      this.markers = new Map();
      this.routeLine = null;

      this._injectControls(options);
    }

    _injectControls(options) {
      // Watermark Resmi RJ-Maps • Indramayu
      const watermark = document.createElement('div');
      watermark.className = 'rj-maps-watermark';
      watermark.innerHTML = '<span class="rj-dot"></span><span>RJ-Maps • Indramayu</span>';
      this.container.appendChild(watermark);

      // Tombol Switch Mode Peta (Jalan / Satelit)
      const layerBtn = document.createElement('button');
      layerBtn.type = 'button';
      layerBtn.className = 'rj-maps-layer-btn';
      layerBtn.textContent = this.activeLayerMode === 'hybrid' ? '🗺️ Mode Jalan' : '🛰️ Mode Satelit';
      layerBtn.addEventListener('click', () => {
        this.toggleLayer(layerBtn);
      });
      this.container.appendChild(layerBtn);

      // Tombol Lokasi GPS Saya
      if (options.showGpsButton !== false) {
        const gpsBtn = document.createElement('button');
        gpsBtn.type = 'button';
        gpsBtn.className = 'rj-maps-gps-btn';
        gpsBtn.title = 'Lokasi Saya';
        gpsBtn.textContent = '🎯';
        gpsBtn.addEventListener('click', () => {
          this.locateUser(options.onGpsFound);
        });
        this.container.appendChild(gpsBtn);
      }
    }

    toggleLayer(btnEl) {
      if (this.activeLayerMode === 'osm') {
        this.map.removeLayer(this.osmLayer);
        this.hybridLayer.addTo(this.map);
        this.activeLayerMode = 'hybrid';
        if (btnEl) btnEl.textContent = '🗺️ Mode Jalan';
      } else {
        this.map.removeLayer(this.hybridLayer);
        this.osmLayer.addTo(this.map);
        this.activeLayerMode = 'osm';
        if (btnEl) btnEl.textContent = '🛰️ Mode Satelit';
      }
    }

    setMarker(key, lat, lng, opts = {}) {
      const pos = [Number(lat), Number(lng)];
      const existing = this.markers.get(key);

      if (existing) {
        existing.setLatLng(pos);
        if (opts.popup) existing.setPopupContent(opts.popup);
        return existing;
      }

      const icon = createPinIcon(opts.type || 'pickup', opts.emoji || '📍');
      const marker = L.marker(pos, {
        icon,
        draggable: Boolean(opts.draggable)
      }).addTo(this.map);

      if (opts.popup) {
        marker.bindPopup(opts.popup);
      }

      if (opts.draggable && typeof opts.onDragEnd === 'function') {
        marker.on('dragend', (e) => {
          const ll = e.target.getLatLng();
          opts.onDragEnd({ lat: Number(ll.lat.toFixed(6)), lng: Number(ll.lng.toFixed(6)) });
        });
      }

      this.markers.set(key, marker);
      return marker;
    }

    removeMarker(key) {
      const m = this.markers.get(key);
      if (m) {
        this.map.removeLayer(m);
        this.markers.delete(key);
      }
    }

    drawRoute(points = []) {
      if (this.routeLine) {
        this.map.removeLayer(this.routeLine);
        this.routeLine = null;
      }
      if (!Array.isArray(points) || points.length < 2) return;

      const latLngs = points.map((p) => [Number(p.lat), Number(p.lng)]);
      this.routeLine = L.polyline(latLngs, {
        color: '#10b981',
        weight: 5,
        opacity: 0.9,
        dashArray: '8, 6'
      }).addTo(this.map);

      this.map.fitBounds(this.routeLine.getBounds(), { padding: [36, 36] });
    }

    fitAllMarkers() {
      const all = Array.from(this.markers.values());
      if (all.length === 0) return;
      if (all.length === 1) {
        this.map.setView(all[0].getLatLng(), 16);
        return;
      }
      const group = L.featureGroup(all);
      this.map.fitBounds(group.getBounds(), { padding: [40, 40] });
    }

    locateUser(callback) {
      if (!navigator.geolocation) {
        window.ReangUtil?.toast('Perangkat tidak mendukung GPS.', 'error');
        return;
      }
      navigator.geolocation.getCurrentPosition(
        (pos) => {
          const lat = Number(pos.coords.latitude.toFixed(6));
          const lng = Number(pos.coords.longitude.toFixed(6));

          // Pastikan masih di dalam batas Indramayu, jika tidak arahkan ke pusat Indramayu
          const inBounds =
            lat >= INDRAMAYU_BOUNDS[0][0] &&
            lat <= INDRAMAYU_BOUNDS[1][0] &&
            lng >= INDRAMAYU_BOUNDS[0][1] &&
            lng <= INDRAMAYU_BOUNDS[1][1];

          const targetLat = inBounds ? lat : INDRAMAYU_CENTER[0];
          const targetLng = inBounds ? lng : INDRAMAYU_CENTER[1];

          this.map.setView([targetLat, targetLng], 16);
          if (!inBounds) {
            window.ReangUtil?.toast('GPS di luar Indramayu, peta dipusatkan ke Alun-Alun Indramayu.', 'error');
          }
          if (typeof callback === 'function') {
            callback({ lat: targetLat, lng: targetLng, inBounds });
          }
        },
        () => {
          window.ReangUtil?.toast('Gagal membaca GPS. Pastikan izin lokasi aktif.', 'error');
        },
        { enableHighAccuracy: true, timeout: 8000 }
      );
    }
  }

  window.RJMaps = {
    INDRAMAYU_CENTER,
    INDRAMAYU_BOUNDS,
    create(containerId, options) {
      return new RJMapEngine(containerId, options);
    }
  };
})();
