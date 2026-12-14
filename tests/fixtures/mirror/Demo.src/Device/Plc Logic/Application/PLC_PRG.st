(*@mirror DECLARATION*)
PROGRAM PLC_PRG
VAR
	fbPump : FB_Pump;
END_VAR
(*@mirror IMPLEMENTATION*)
fbPump(bStart := GVL.bEnable);
