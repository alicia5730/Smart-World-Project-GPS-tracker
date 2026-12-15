const form=document.getElementById('setup');
form.addEventListener('submit',async e=>{
  e.preventDefault();const error=document.getElementById('error');error.textContent='';
  try{
    const response=await fetch('/api/bootstrap/admin',{method:'POST',headers:{'Content-Type':'application/json','Authorization':'Bearer '+document.getElementById('token').value},
      body:JSON.stringify({phone:document.getElementById('phone').value,name:document.getElementById('name').value})});
    const v=await response.json();if(!response.ok||!v.ok)throw new Error(v.error||'Registratie mislukt');
    document.getElementById('manual').textContent=v.manualSecret;
    document.getElementById('activation').textContent=v.activationCode;
    document.getElementById('qr').src=v.qrDataUrl;
    form.remove();document.getElementById('done').style.display='block';
  }catch(err){error.textContent=err.message;}
});
