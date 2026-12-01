document.getElementById("grant").onclick = async () => {
  const message = document.getElementById("message");
  try {
    const media = await navigator.mediaDevices.getUserMedia({audio: true});
    media.getTracks().forEach(t => t.stop());
    message.textContent = "Permissão concedida. Volte à aba do Meet e clique em Iniciar.";
  } catch (error) { message.textContent = error.message; }
};
