
(function(){
  // Isi aset 2D layanan ReangJek (buatan Yuti + troli contact sheet koordinator)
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
  function segarkan(){
    if(btn) btn.textContent=sudahMasuk()?'Profil Saya':'Masuk / Daftar';
    var u=window.rjState&&window.rjState.currentUserProfile;
    if(sapa&&u&&u.name) sapa.textContent='Halo, '+String(u.name).split(' ')[0]+'!';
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
