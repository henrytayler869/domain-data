/** Giao diện sáng / tối. Chưa chọn lần nào → theo cài đặt của máy. */
export const THEME_KEY = "theme";

/** Chạy trong <head> trước khi vẽ trang, để không chớp trắng khi đang dùng giao diện tối. */
export const THEME_SCRIPT = `(function(){var t=null;try{t=localStorage.getItem("${THEME_KEY}")}catch(e){}
document.documentElement.classList.toggle("dark",t?t==="dark":matchMedia("(prefers-color-scheme: dark)").matches)})()`;
