
(function(){var p=location.pathname;
var tabs=[['/','Beranda','M4 11l8-7 8 7v9h-6v-6H10v6H4z'],['/pesanan','Pesanan','M6 3h12v18H6z M9 8h6M9 12h6M9 16h4'],['/dompet','Dompet','M3 7h18v12H3z M16 13h5v4h-5z'],['/profil','Profil','M12 12a5 5 0 1 0 0-10 5 5 0 0 0 0 10z M4 21c1-4 4-6 8-6s7 2 8 6']];
var nav=document.createElement('nav');nav.className='cp-tab';
nav.innerHTML=tabs.map(function(t){var on=(t[0]==='/'?p==='/':p.indexOf(t[0])===0);
return "<a href='"+t[0]+"' class='"+(on?'on':'')+"'><svg viewBox='0 0 24 24' fill='none' stroke='currentColor' stroke-width='2'><path d='"+t[2]+"'/></svg>"+t[1]+"</a>"}).join('');
document.body.appendChild(nav);})();
