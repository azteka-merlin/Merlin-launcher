; Transparent x64 tail calls preserve the complete legacy export/ordinal surface.
option casemap:none
EXTERN MerlinResolveDwmExport:PROC
.code

DWM_THUNK MACRO symbol:req, ordinal:req
PUBLIC symbol
symbol PROC FRAME
    sub rsp, 0A8h
    .allocstack 0A8h
    .endprolog
    mov [rsp+20h], rcx
    mov [rsp+28h], rdx
    mov [rsp+30h], r8
    mov [rsp+38h], r9
    movdqu [rsp+40h], xmm0
    movdqu [rsp+50h], xmm1
    movdqu [rsp+60h], xmm2
    movdqu [rsp+70h], xmm3
    mov ecx, ordinal
    call MerlinResolveDwmExport
    mov r11, rax
    mov rcx, [rsp+20h]
    mov rdx, [rsp+28h]
    mov r8, [rsp+30h]
    mov r9, [rsp+38h]
    movdqu xmm0, [rsp+40h]
    movdqu xmm1, [rsp+50h]
    movdqu xmm2, [rsp+60h]
    movdqu xmm3, [rsp+70h]
    add rsp, 0A8h
    jmp r11
symbol ENDP
ENDM

DWM_THUNK DllCanUnloadNow, 111
DWM_THUNK DllGetClassObject, 115
DWM_THUNK DwmAttachMilContent, 116
DWM_THUNK DwmDefWindowProc, 117
DWM_THUNK DwmDetachMilContent, 118
DWM_THUNK DwmEnableBlurBehindWindow, 119
DWM_THUNK DwmEnableComposition, 102
DWM_THUNK DwmEnableMMCSS, 120
DWM_THUNK DwmExtendFrameIntoClientArea, 121
DWM_THUNK DwmFlush, 122
DWM_THUNK DwmGetColorizationColor, 123
DWM_THUNK DwmGetCompositionTimingInfo, 125
DWM_THUNK DwmGetGraphicsStreamClient, 126
DWM_THUNK DwmGetGraphicsStreamTransformHint, 129
DWM_THUNK DwmGetTransportAttributes, 130
DWM_THUNK DwmGetUnmetTabRequirements, 133
DWM_THUNK DwmGetWindowAttribute, 134
DWM_THUNK DwmInvalidateIconicBitmaps, 149
DWM_THUNK DwmIsCompositionEnabled, 188
DWM_THUNK DwmModifyPreviousDxFrameDuration, 189
DWM_THUNK DwmQueryThumbnailSourceSize, 190
DWM_THUNK DwmRegisterThumbnail, 191
DWM_THUNK DwmRenderGesture, 192
DWM_THUNK DwmSetDxFrameDuration, 193
DWM_THUNK DwmSetIconicLivePreviewBitmap, 194
DWM_THUNK DwmSetIconicThumbnail, 195
DWM_THUNK DwmSetPresentParameters, 196
DWM_THUNK DwmSetWindowAttribute, 197
DWM_THUNK DwmShowContact, 198
DWM_THUNK DwmTetherContact, 199
DWM_THUNK DwmTetherTextContact, 156
DWM_THUNK DwmTransitionOwnedWindow, 200
DWM_THUNK DwmUnregisterThumbnail, 201
DWM_THUNK DwmUpdateThumbnailProperties, 202
DWM_THUNK DwmpAllocateSecurityDescriptor, 136
DWM_THUNK DwmpDxGetWindowSharedSurface, 100
DWM_THUNK DwmpDxUpdateWindowSharedSurface, 101
DWM_THUNK DwmpDxgiIsThreadDesktopComposited, 128
DWM_THUNK DwmpEnableDDASupport, 143
DWM_THUNK DwmpFreeSecurityDescriptor, 137
DWM_THUNK DwmpGetColorizationParameters, 127
DWM_THUNK DwmpRenderFlick, 135
DWM_THUNK DwmpSetColorizationParameters, 131
DWM_THUNK DwmpUpdateProxyWindowForCapture, 183
DWM_THUNK MerlinDwmOrdinal103, 103
DWM_THUNK MerlinDwmOrdinal104, 104
DWM_THUNK MerlinDwmOrdinal105, 105
DWM_THUNK MerlinDwmOrdinal106, 106
DWM_THUNK MerlinDwmOrdinal107, 107
DWM_THUNK MerlinDwmOrdinal108, 108
DWM_THUNK MerlinDwmOrdinal109, 109
DWM_THUNK MerlinDwmOrdinal110, 110
DWM_THUNK MerlinDwmOrdinal112, 112
DWM_THUNK MerlinDwmOrdinal113, 113
DWM_THUNK MerlinDwmOrdinal114, 114
DWM_THUNK MerlinDwmOrdinal124, 124
DWM_THUNK MerlinDwmOrdinal132, 132
DWM_THUNK MerlinDwmOrdinal138, 138
DWM_THUNK MerlinDwmOrdinal139, 139
DWM_THUNK MerlinDwmOrdinal140, 140
DWM_THUNK MerlinDwmOrdinal141, 141
DWM_THUNK MerlinDwmOrdinal142, 142
DWM_THUNK MerlinDwmOrdinal144, 144
DWM_THUNK MerlinDwmOrdinal145, 145
DWM_THUNK MerlinDwmOrdinal146, 146
DWM_THUNK MerlinDwmOrdinal147, 147
DWM_THUNK MerlinDwmOrdinal148, 148
DWM_THUNK MerlinDwmOrdinal150, 150
DWM_THUNK MerlinDwmOrdinal151, 151
DWM_THUNK MerlinDwmOrdinal152, 152
DWM_THUNK MerlinDwmOrdinal153, 153
DWM_THUNK MerlinDwmOrdinal154, 154
DWM_THUNK MerlinDwmOrdinal155, 155
DWM_THUNK MerlinDwmOrdinal157, 157
DWM_THUNK MerlinDwmOrdinal158, 158
DWM_THUNK MerlinDwmOrdinal159, 159
DWM_THUNK MerlinDwmOrdinal160, 160
DWM_THUNK MerlinDwmOrdinal161, 161
DWM_THUNK MerlinDwmOrdinal162, 162
DWM_THUNK MerlinDwmOrdinal163, 163
DWM_THUNK MerlinDwmOrdinal164, 164
DWM_THUNK MerlinDwmOrdinal165, 165
DWM_THUNK MerlinDwmOrdinal166, 166
DWM_THUNK MerlinDwmOrdinal167, 167
DWM_THUNK MerlinDwmOrdinal168, 168
DWM_THUNK MerlinDwmOrdinal169, 169
DWM_THUNK MerlinDwmOrdinal170, 170
DWM_THUNK MerlinDwmOrdinal171, 171
DWM_THUNK MerlinDwmOrdinal172, 172
DWM_THUNK MerlinDwmOrdinal173, 173
DWM_THUNK MerlinDwmOrdinal174, 174
DWM_THUNK MerlinDwmOrdinal175, 175
DWM_THUNK MerlinDwmOrdinal176, 176
DWM_THUNK MerlinDwmOrdinal177, 177
DWM_THUNK MerlinDwmOrdinal178, 178
DWM_THUNK MerlinDwmOrdinal179, 179
DWM_THUNK MerlinDwmOrdinal180, 180
DWM_THUNK MerlinDwmOrdinal181, 181
DWM_THUNK MerlinDwmOrdinal182, 182
DWM_THUNK MerlinDwmOrdinal184, 184
DWM_THUNK MerlinDwmOrdinal185, 185
DWM_THUNK MerlinDwmOrdinal186, 186
DWM_THUNK MerlinDwmOrdinal187, 187

END
