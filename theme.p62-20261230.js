(function(){var t=null;try{t=localStorage.getItem('secondyes-theme')}catch(e){}
if(t!=='light'&&t!=='dark'){t=window.matchMedia&&matchMedia('(prefers-color-scheme: light)').matches?'light':'dark'}
document.documentElement.dataset.theme=t;var m0=document.querySelector('meta[name=theme-color]');if(m0)m0.content=t==='dark'?'#000000':'#ffffff';
document.addEventListener('DOMContentLoaded',function(){var b=document.getElementById('themeBtn');if(!b)return;
function sync(){var d=document.documentElement.dataset.theme==='dark';b.setAttribute('aria-label',d?'Switch to light mode':'Switch to dark mode');var i=document.getElementById('themeIcon');if(i)i.innerHTML=d?'<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>':'<path d="M20 14.5A8.5 8.5 0 1 1 9.5 4a7 7 0 0 0 10.5 10.5z"/>';var m=document.querySelector('meta[name=theme-color]');if(m)m.content=d?'#000000':'#ffffff'}
b.addEventListener('click',function(){var n=document.documentElement.dataset.theme==='dark'?'light':'dark';document.documentElement.dataset.theme=n;try{localStorage.setItem('secondyes-theme',n)}catch(e){}sync()});sync()})})();
