// 外发页复用评分台的逐卷快照、截图和评分对照，导出目标是浏览器下载目录。
async function makeReturnZip(ticket, confirmed) {
  const records = Object.create(null);
  const entries = new Map();
  for (const [trial, {root, stamp, config, files}] of confirmed) {
    const sha256 = {};
    for (const [path, text] of Object.entries(files)) {
      if (entries.has(root + path)) throw Error("标注版本目录重复，请重新确认 " + trial);
      const bytes = path.endsWith(".png")
        ? Uint8Array.from(atob(text.split(",").pop()), c => c.charCodeAt(0))
        : encoder.encode(text);
      entries.set(root + path, bytes);
      sha256[path] = await digest(bytes);
    }
    records[trial] = {root, stamp, config, sha256};
  }
  const manifest = {format:"pcb-review-return/2", batch:ticket, trials:[...confirmed.keys()], records};
  entries.set("回传清单.json", encoder.encode(JSON.stringify(manifest)));
  return makeZip([...entries]);
}

function confirmReturns() {
  if (importing || !task?.session) return;
  const batch = task.source.bound;
  const selected = reportPapers().filter(p => !p.blank && wasEdited(p));
  if (!selected.length) {
    dialog("导出回传 ZIP", "<p>请先评卷，并在「成绩汇总」中勾选要回传的答卷。</p>");
    return;
  }
  const confirmed = new Map();
  let position = 0;

  function finish() {
    const missing = activePapers().filter(p => !confirmed.has(p.name)).map(p => p.name);
    const filename = batch.label + "_回传_" + new Date().toISOString().replace(/\D/g, "").slice(0, 14) + ".zip";
    dialog("核对回传清单", `<div class="savePlan">
      <section><b>已确认 ${confirmed.size} / ${activePapers().length} 卷</b>
      <p>${escapeHTML([...confirmed.keys()].join("、") || "尚未确认答卷")}</p></section>
      ${missing.length ? "<section>本次未提交　" + escapeHTML(missing.join("、")) + "。草稿保留在当前浏览器。</section>" : ""}
      <p>下载后，把这个 ZIP 发回给发卷人。</p>
      <div class="outPath">${escapeHTML(filename)}</div>
      <div class="row wrap"><button id="backToDesk">继续评分</button><div class="grow"></div>
      <button class="primary" id="returnZip" ${confirmed.size ? "" : "disabled"}>下载回传 ZIP</button></div>
    </div>`);
    $("backToDesk").onclick = closeDialog;
    const button = $("returnZip");
    button.onclick = async () => {
      button.disabled = true;
      try {
        download(filename, await makeReturnZip(batch.ticket, confirmed));
        button.textContent = "再次下载";
        status("已请求下载 " + confirmed.size + " 份答卷");
      } catch (err) {
        tell(err.message);
      } finally {
        button.disabled = false;
      }
    };
  }

  function next() {
    if (position === selected.length) return finish();
    const p = selected[position++];
    const total = stats(p);
    let payload, error = "";
    try {
      if (!total.complete) throw Error("请补齐各项分数并检查范围，或先跳过本卷。");
      if (p.record.custom || !task.session.available.includes(p.name)) throw Error("答卷或评分项与发卷清单不一致。");
      payload = prepareExport(task, p);
    } catch (err) {
      error = err.message;
    }
    const files = payload ? Object.keys(payload.files).map(last).join("、") : "";
    const missing = p.record.items.filter(item => !item.note.trim()).length;
    const tips = [missing ? missing + " 项未写评语" : "", !p.record.overall.trim() ? "未写整卷评语" : ""].filter(Boolean);
    dialog("逐卷确认　" + position + " / " + selected.length, `<div class="savePlan">
      <div><h3>${escapeHTML(batch.label)}　${escapeHTML(p.name)}</h3>
      <p>${escapeHTML(task.title)}　人工分 ${total.complete ? total.total + " / " + total.max : "未完成"}</p>
      ${payload ? "<p>专家工程验收　" + expertAcceptance(p,total) + "</p>" : ""}
      <div class="outPath">${escapeHTML(p.boards.map(b => b.path).join("、"))}</div></div>
      <section>${p.record.items.map((item,i) => "<b>" + escapeHTML(p.rows[i].id) + "　" + escapeHTML(item.value || "—") + "</b>").join("　　")}
      <p style="white-space:pre-wrap">${escapeHTML(p.record.overall)}</p>
      <small>${escapeHTML(tips.join("，"))}</small></section>
      ${payload ? `<section><b>回传内容</b><p>${escapeHTML(files)}</p><div class="outPath">ZIP 内目录 ${escapeHTML(payload.root + payload.dir)}</div></section>` : ""}
      <p role="alert" class="warn">${escapeHTML(error)}</p>
      <div class="saveActions row wrap"><button id="endReturns">只导出已确认卷</button><div class="grow"></div>
      <button id="skipReview">跳过本卷</button>
      <button class="primary" id="confirmReview" ${payload ? "" : "disabled"}>确认本卷</button></div></div>`, "wide");
    $("endReturns").disabled = !confirmed.size;
    $("endReturns").onclick = finish;
    $("skipReview").onclick = next;
    $("confirmReview").onclick = () => {
      confirmed.set(p.name, payload);
      next();
    };
  }
  next();
}
