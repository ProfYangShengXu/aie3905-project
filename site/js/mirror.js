// collage2 实时演示的挂载点。
// 摄像头在 iframe 里申请：这样关掉这一节就真的释放设备（移除 iframe 即断开流），
// 也不会污染主文档的权限状态。

const start = document.getElementById("mirror-start");
const stop = document.getElementById("mirror-stop");
const stage = document.getElementById("mirror-stage");
const status = document.getElementById("mirror-status");
const note = document.getElementById("mirror-note");

if (start && stage) {
  let frame = null;
  let clearTimer = 0;

  const say = (text) => {
    status.textContent = text;
    status.hidden = !text;
  };

  const open = () => {
    if (frame) return;
    stage.hidden = false;
    say("正在载入实时组件…首次会弹出摄像头权限请求。");

    frame = document.createElement("iframe");
    frame.title = "collage2 实时：组件拼成的人";
    frame.src = "./collage2/realtime.html";
    // 只申请摄像头；麦克风归提问服务那一节，别在这里一并要。
    frame.setAttribute("allow", "camera");
    frame.setAttribute("allowfullscreen", "");

    frame.addEventListener("load", () => {
      say("已载入。若画面是黑的，多半是摄像头被别的页面占着——把那个页面关掉，然后点「重新载入」。");
      clearTimeout(clearTimer);
      clearTimer = setTimeout(() => {
        if (status.textContent.startsWith("已载入")) say("");
      }, 8000);
    });
    frame.addEventListener("error", () => {
      say("实时组件加载失败：找不到 collage2/realtime.html。检查 site/ 下有没有这个目录。");
    });

    stage.appendChild(frame);
    stop.hidden = false;
    start.textContent = "重新载入";
    note.textContent = "摄像头正在使用中。关掉这一节就会释放设备。";
  };

  const close = () => {
    if (!frame) return;
    clearTimeout(clearTimer);
    frame.remove();          // 移除 iframe = 结束 getUserMedia 的宿主文档
    frame = null;
    stage.hidden = true;
    say("");
    stop.hidden = true;
    start.textContent = "开启摄像头";
    note.textContent = "需要摄像头权限。同一时间只能有一个页面占用摄像头；关掉这一节就会释放。";
  };

  start.addEventListener("click", () => {
    if (frame) close();
    open();
  });
  stop.addEventListener("click", close);

  // 切到别的小节时别让摄像头一直开着：离开视口就释放。
  if ("IntersectionObserver" in window) {
    const io = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting && frame) close();
        }
      },
      { threshold: 0 }
    );
    io.observe(stage);
  }
}
