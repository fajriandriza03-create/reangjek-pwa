(function(){
  function isi(){
    if(!window.RJ_MANGGA_IMG)return;
    document.querySelectorAll('img[data-mangga]').forEach(function(i){
      var s=window.RJ_MANGGA_IMG[i.getAttribute('data-mangga')];
      if(s&&i.getAttribute('src')!==s)i.src=s;
    });
  }
  isi();new MutationObserver(isi).observe(document.body,{childList:true,subtree:true});
  function sudahMasuk(){return !!((window.rjState&&window.rjState.currentUserProfile)||(window.firebase&&firebase.auth&&firebase.auth().currentUser));}
  window.mgAuth=function(){
    if(sudahMasuk()){location.href='/profil';return;}
    if(window.openLoginModal)window.openLoginModal('/profil','Masuk / Daftar Akun');
  };
  var btn=document.getElementById('mgBtnMasuk');
  function segarkan(){if(btn)btn.textContent=sudahMasuk()?'Profile Saya':'Masuk / Daftar';}
  segarkan();var n=0,iv=setInterval(function(){segarkan();if(++n>20)clearInterval(iv);},1000);
  var keluar=document.getElementById('mgKeluar');
  if(keluar)keluar.onclick=async function(){
    try{if(window.firebase&&firebase.auth)await firebase.auth().signOut();}catch(e){}
    location.href='/';
  };
  var p=location.pathname.replace(/\/+$/,'')||'/';
  if(['/motor','/makanan','/jastip','/belanja','/paket'].indexOf(p)>=0)return;
  var tabs=[['/','Beranda','M4 11l8-7 8 7v9h-6v-6H10v6H4z'],['/pesanan','Pesanan','M7 3h10v18H7z M10 8h4M10 12h4M10 16h3'],['/dompet','Dompet','M3 7h18v12H3z M16 13h5v4h-5z'],['/profil','Profile','M12 12a5 5 0 1 0 0-10 5 5 0 0 0 0 10z M4 21c1-4 4-6 8-6s7 2 8 6']];
  var nav=document.createElement('nav');nav.className='mg-tab';
  nav.innerHTML=tabs.map(function(t){
    var on=(t[0]==='/'?p==='/':p.indexOf(t[0])===0);
    return "<a href='"+t[0]+"' class='"+(on?'on':'')+"'><svg viewBox='0 0 24 24' fill='none' stroke='currentColor' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'><path d='"+t[2]+"'/></svg>"+t[1]+"</a>";
  }).join('');
  document.body.appendChild(nav);
})();
