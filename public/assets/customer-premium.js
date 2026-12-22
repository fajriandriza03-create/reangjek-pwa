
(function(){
  // Isi aset 2D layanan ReangJek (buatan Yuti + ojek/troli contact sheet koordinator)
  function isiGambar(){
    if(!window.RJ_LAYANAN_IMG) return;
    document.querySelectorAll('img[data-layanan]').forEach(function(i){
      var s=window.RJ_LAYANAN_IMG[i.getAttribute('data-layanan')];
      if(s && i.getAttribute('src')!==s) i.src=s;
    });
  }
  isiGambar();
  new MutationObserver(isiGambar).observe(document.body,{childList:true,subtree:true});
  // Tombol Masuk/Profil di beranda premium
  function sudahMasuk(){
    return !!((window.rjState&&window.rjState.currentUserProfile)||(window.firebase&&firebase.auth&&firebase.auth().currentUser));
  }
  window.cpAuth=function(){
    if(sudahMasuk()){ location.href='/profil'; return; }
    if(window.openLoginModal) window.openLoginModal('/profil','Masuk / Daftar Akun');
  };
  var btn=document.getElementById('cpBtnMasuk'), sapa=document.getElementById('cpSapa');
  function sapaanJam(){var h=new Date().getHours();return h<11?'Selamat Pagi':h<15?'Selamat Siang':h<19?'Selamat Sore':'Selamat Malam'}
  var terakhirDimuat=false;
  function esc(t){return String(t==null?'':t).replace(/[&<>"']/g,function(c){return{'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]})}
  function muatTerakhir(){
    var el=document.getElementById('cpLastBody');
    if(!el||terakhirDimuat||!sudahMasuk()||!window.ReangApi) return;
    terakhirDimuat=true;
    window.ReangApi.get('/api/customer/order-list').then(function(r){
      var all=(r&&(r.orders||r.data&&r.data.orders))||[];
      if(!all.length) return;
      var o=all[0], svc=String(o.service||o.type||'motor').toLowerCase();
      var rute=(o.pickupAddress||o.from||o.restoName||'')+((o.dropoffAddress||o.to)?' \u2192 '+(o.dropoffAddress||o.to):'');
      var st=String(o.status||'').toLowerCase();
      var label=['selesai','completed'].indexOf(st)>=0?'Selesai':['dibatalkan','cancelled'].indexOf(st)>=0?'Dibatalkan':'Dalam proses';
      var tgl=o.createdAt?new Date(o.createdAt):null;
      var waktu=tgl&&!isNaN(tgl)?' \u2022 '+tgl.toLocaleDateString('id-ID',{day:'numeric',month:'short'})+', '+tgl.toLocaleTimeString('id-ID',{hour:'2-digit',minute:'2-digit'}):'';
      var href={'motor':'/motor','mobil':'/motor?kendaraan=mobil','makanan':'/makanan','jastip':'/jastip','paket':'/paket','belanja':'/belanja'}[svc]||'/pesanan';
      el.innerHTML="<div class='cp-last-row'><div class='cp-last-ico'><svg width='30' height='30' viewBox='0 0 24 24' fill='none' stroke='#fff' stroke-width='1.8' stroke-linecap='round' stroke-linejoin='round'><circle cx='5.5' cy='17' r='3.2'/><circle cx='18.5' cy='17' r='3.2'/><path d='M5.5 17h4l2.5-6h4l2.5 6M9 8h3l1.5 3'/></svg></div><div class='cp-last-main'><div class='cp-last-route'>"+esc(rute||'Pesanan '+svc)+"</div><div class='cp-last-status'>"+label+waktu+"</div></div><div class='cp-last-side'><div class='cp-last-price'>Rp "+Number(o.total||o.fare||0).toLocaleString('id-ID')+"</div><a class='cp-again' href='"+href+"'>Pesan Lagi</a></div></div>";
    }).catch(function(){terakhirDimuat=false});
  }
  function segarkan(){
    if(btn) btn.textContent=sudahMasuk()?'Profil Saya':'Masuk / Daftar';
    var u=window.rjState&&window.rjState.currentUserProfile;
    if(sapa) sapa.textContent='Halo, '+(u&&u.name?String(u.name).split(' ')[0]+', ':'')+sapaanJam()+'!';
    muatTerakhir();
  }
  segarkan(); var n=0, iv=setInterval(function(){ segarkan(); if(++n>20) clearInterval(iv); },1000);
  // Tab bawah hanya di halaman utama, jangan menutupi tombol pesan layanan
  var p=location.pathname.replace(/\/+$/,'')||'/';
  var layanan=['/motor','/makanan','/jastip','/belanja','/paket'];
  if(layanan.indexOf(p)>=0) return;
  var tabs=[['/','Beranda','M4 11l8-7 8 7v9h-6v-6H10v6H4z'],['/pesanan','Pesanan','M6 3h12v18H6z M9 8h6M9 12h6M9 16h4'],['/dompet','Dompet','M3 7h18v12H3z M16 13h5v4h-5z'],['/profil','Profil','M12 12a5 5 0 1 0 0-10 5 5 0 0 0 0 10z M4 21c1-4 4-6 8-6s7 2 8 6']];
  var nav=document.createElement('nav'); nav.className='cp-tab';
  nav.innerHTML=tabs.map(function(t){
    var on=(t[0]==='/'?p==='/':p.indexOf(t[0])===0);
    return "<a href='"+t[0]+"' class='"+(on?'on':'')+"'><svg viewBox='0 0 24 24' fill='none' stroke='currentColor' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'><path d='"+t[2]+"'/></svg>"+t[1]+"</a>";
  }).join('');
  document.body.appendChild(nav);
})();
