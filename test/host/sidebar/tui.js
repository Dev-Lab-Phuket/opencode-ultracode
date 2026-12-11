import {Plugin} from "@opencode/plugin/tui";
export default Plugin.define({id:"sidebar.navigation.fixture",setup(ctx){const timer=setTimeout(()=>ctx.ui.router.navigate({type:"session",sessionID:"ses_sidebar_fixture"}),4000);return ()=>clearTimeout(timer);}});
