/**
 * Cloudflare Worker: Multi-Service MCP Gateway for mcp.ixo.app
 *
 * Routes:
 *   GET  /                     -> ixo.app MCP Hub index page
 *   GET  /traffic              -> TrafficBot MCP Landing & TDX Key Binding Portal
 *   ALL  /traffic/mcp          -> TrafficBot MCP StreamableHTTP endpoint
 *   ALL  /traffic/api/*        -> TrafficBot MCP API (e.g. /traffic/api/bind-tdx)
 *   ALL  /mcp                  -> Alias to TrafficBot MCP endpoint
 *   ALL  /api/*                -> Alias to TrafficBot MCP API
 *   GET  /authorize            -> Legacy OAuth same-window polling page
 *   ALL  /.well-known/*        -> OAuth discovery passthrough
 */

const TRAFFIC_UPSTREAM = 'https://yqpigatgtxvytmkxumxu.supabase.co/functions/v1/mcp-server';
const FAVICON_LIGHT_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAYAAACqaXHeAAAAAXNSR0IArs4c6QAAADhlWElmTU0AKgAAAAgAAYdpAAQAAAABAAAAGgAAAAAAAqACAAQAAAABAAAAQKADAAQAAAABAAAAQAAAAABlmWCKAAAf/ElEQVR4Ae07d3xUxdZzd/feuy3bN5UISUgPLSAISgnPghFUkIDlPaWpoICAAiogEQRERJQqIiIgoESfIoIiUkUUDCUJIZUEAim72d7rvd+Z5bu4CQuCz++v782PMLv3njltZs45c+YsQv9t/781QNyq+GwB4o/8x/lko13a08mjB2SqyadbHf4TOpvn81ixt3TPS/4zBJHtu1V8/wlcTc1eesqulK4mN901WkU/Ey3i9a+woM3I692XpHQUbzuQVUcUoeCt0PhTBWDBB/e7MORSK/mi2S3q72UlUi/DoqDPjwg+H1EU/LFOVk75S+Jlvo3PD/JsHn9Phv1WiN8uzNqfS5Wbj0jHN9qET1t9ZLaPJ+F5vSBnkEE8UoBoPotonsuppDwHk1Te1Qdmpf4EAjI3o3NTBUzY8FvML5fiP7jijBrtYMSIDQYQwWJ8PIQIGMri4fCdhX+gDCHJQ1rKUNJVa5u+5+WMQzcjfLvvBi+puL/Konjf6FNkev1An/VjsohAfPwffL7KB/5ECCgURdhRgtS1Nb+PbsbyYb0MN6J3QwWM/7i88/fVii16n7pvIOBDPJaPCJJEQsKN/2wEG7QxPJ4wEORr3IQM+f0swHhAN0Ikp1zOnjHmF/bP6rw1xNuNqN/CcxCSyHunbvzZlqjVloCEJoJBxPJIRPIJJEIWhuQxBoIJ+hjEl/mQSOZipYgJugEziwQkjeJI3S+Ds6zPbB7T5UIkchEV8Nz683F762W7mj2qnkzAxyMIGskFNo9G6vq8g4IoStU6z6X4a801mmSx7hI/6ZJZOrTZRo0xBZQJrN8HDPKQkvYGe8RaxhyYmfxZJMK38gwLf987NWOLdcqPLF4hiMwgAZ9Casp8MVbq25ysCexJEFkvqqnz3iZnD0WVTdSt0UQW6D10gSMoFbJBP2wNmokTGk8M7W149MMR3fTt6V6nAHZnAT/17OJPL7oTRwcDXpIP2o6hjWU94jzP756eegIGRNxTEzefTfipWrH0ikv9lBdMIQtbREG5nUlqU8GZOenftyd8K9/7Lyx9tMwS/4XFK6IIlkViAYOS5MZN/8hwvPbBk110kXCA0ngPLK+4q6xFsUHvk2XhbcsnaX+KpGl7xcLZ4wmiqI1xvE4Bg5fVDStuVH5uD/DEBAgfL7SUDUltzf/42W5XIhEMf8au70n2aP5qRYUl+kW/PwDzx0cK2m29s4Np5L7paT+Fw/7Z54GLztx31hhfZPNFyRHYHRGFULqidelpNmkuUYgA+c3biG3nO/56Vvl9i0eRSbBeJCVZZ26cbuThWRk/hI9sowD2UKEg+cexey451f9gGZavoLyOexIbB+6e3u00N2j97t3i7VWZAxtt/E5yijX0TbH8svqJ3CbuPcaRun/MugZX7AS/3w/zAStIaDH16WjL3zU57QQHd7N++NqKgcfqlN8YvFEK2N8hT5Oj0K35fcC4aUTe4WvCj91Rm1h2gbjH7uDJ4+OIhkkjmg6NSuyHDUCoDVlW2vd4U8xBu08kJEgqcIeweXd97qwCYtQfq6CNAgreL0nf3xBz3OqVqvhgSVPELZuqltwxjkM4dGVVt9LGqE+MPmmuj6UQnwgiBeloSZKZZvw6N3MHB7ezfCc1d0efrRed0aN82F3yKKSlLZd63mHM/35q9nkOLlI/eEVJ7rnGmD16jzwWsT5EgiHrJGpYX33/c5M54bFt6Lug4pl6u3qpNRAVHQBvRPMCSEvaTnZV2Z7+dnZGFcaN4VJm12+/5El4nA24kYx26/KzTH22T8i6xNEGf/JHu8TI7/EwYhH4OiQinIxS7ivi3r62uUJ99op452WPNtcNexx7Bo8viFrcitgKk3bTgysq7+ZgR2WP8s0e4p7QSWL6QUAKwWr4kMGr6niuSbXrha3lnTm49v0jK09nnWvUfNnqlcUSjBfRJIXSxC3//qA/8RInPB5z79Lqe89btBt07qhoD6yyIPDi8jKowaPtfdYoLir8+owCw8Hsslo186UIuVgGtqOPkUTVGSRd8TuutVFArIyeGfQHhSzBQ0KerzVRRJRzgD/WEwWtfm0aCoCrgwbaxQQQDxi1MXK6tlU4DWscv8MNB0PDuzY/nkDrDvIENCjBgxpd6s7flsm/fHzV6firUH/8/68NlUmnrkR/2+pXJWGFgeFCHUW6Hxbne8bk56d6OUi2EPHqLMJXbEGZgAiZAh72/FelBd4M/ugu+86LH+bgFUFPCYmcFuAUBVhEUlJyKPcO920UoG8KaBgC1hP8owSsPTZOHNpPWDCDW5TrZyAWCIkejgJCEPDNNg+ZjdhiQfibpaN6WR/s1PBEosj4OxLASgh6UJM3utuxK9H/nrLztDYc9tQFYoQ+EJMScl0CEXge/aF+afVPPNIuqvyu526hxU2lIOZqQIY1ToT0fvV/L3w2uPg9OdwxCqtbTPKceMrYQIC8Qyh4jHuH+zYKkMvp/0UW8nUCd8Adeg9EWB7B2nDwFzbJ+As0IAwrRsAPWlFRr+tc5IeT7tY/1LmlIFZoKEd8GpjwomaPts++UvWXKw5dXaoYi1oUrJQiC6JpEUoU6k7cn2Ec/enYPJi5tm2o9JSPL2BsRIh1BnYr0MczBD0Cm0SwPATR+bVQ3OeK4uEo6SrfBOtmmMvhGNsoAFGBr3k8nh+Hu24fX1PfiGI44E4K936wCxAEXNU5L2y941VBUWCFCorb4vvfwWsm5F7KjdcN19DGGpYvQAws1Tpn9ICV++Wfbjp0CJYGQkfZrO97a1of6q25POWxbu6hm8bltnK0w/tS1XBaSBJ8zCMPYgMcH1zdkAxiWBJJkA11UAT3cWNMDB3vY3gq/B22ledCq3cd9w73bRi2tVo/o3mwAQkGeZBEavSQeRzwweSyn+LE5k1CikQMuDYWlMoS0MPso6AXNTll92TMU3+AAyluTHj/3Us9avJSTAXxQpsOOIHDlA9dccU9sujHOz4uLy+nwLczP7yetffn15JXL38yPWLsXs7upJ74UrpZ75R3ZRFEnEiAgjxQKPDAgKcR0gIUIzas+WH6jl842jqvKM/DSsEIBRFNuAJxQmcp9w73bRTQJ9FTIuY7L8Mks/iQpbOhCeuLi8UYkBg1Krjoyd8nZigb58RR9moV7XQqafsVEd/tZHh85AUL0+DUTsqtWroUGyo8pn37YmJOyZ0JphEayqlngXF/wA+WO+Gpx7+QfMgWDmpjP9qPZdmd/IfndF9V44h5zA82hwDhpQKHWUOZLqtIhyOWtlVmS6+8un2EfTpBFIa24sZjlVGtFmIcrABwxTxGyHPXD87xl4XjDu3q8Add3qhdUGXrMCsQ8NIkzFS6smlZCer8Kp4hDm737vXife6BMQniVsuuM5q8SlPsDoufgliNQWISoWS5bmZZYeflgByvz+vaoGVlg0qbY3eZfFEygg0gCk6RSVEt71bwk2eH0+EGgkIF3VH18kprwlS/F4wZnDy1pNXaN9Y6rEfq+bIWT4ZicMcy3ah+o64FQXgSMv11K+ocsVN9jB/RAtKbqWxZcPaN5MUcXtxfp4CZm8pjt55THNF7o1KBFCElAyhNY5x6ak7aqvCB3GdsCvKW1Iw/3apab/eJwTQEURQZZLvHGF48+mrKhzdSQv57NY+cbFLuMHokIrCMcJQmUGeFfmFpefKb4ckMwM+7c0HtQgivX3f5GcRCAKakHM7u0brRh17tsofjI7zHY/ovvjALeFri9sHsg9WMIQ3nnxzUmtf+aHzdUl02NrslWe2aEyXwu7BhdfgoVKVXL++zoPyf4US4z1jAQ6+lbuwsM70sFrhDRsnuJ4kSnWJl77eqRnFw7fu9M1J3Zatbx8tIp4+FLeTxE6jepp7Xt1v9y1ipGB733d+seanconrd6YNHDIUPWP4slXn8jYTH4+5cUD6mRK9Y7PGBjYKTqUzgsnfVOGa2Fx7DXqcA/PCX11P/naU2vinhgS0kAsgRFJEXbNEf5y+vbuNDMSxuWAmnClM/SFOY5onB3GCDY/eLBNVm1cb73qnKx08itSOvZe5I1RgmRfF9EM0yEM0J0DmjYnHPBRXP4lkcsOTC8/VWzbseH9hVmI0oysV01xqnHpubvjMSPqywexaVP1lliV7nCNAEAzjlpN+TozbN+eG17GueIXxsSNPhD7jPmIHMuVVv1DsT5vvAkeKTnZJy2TJjdI/+MjvnEAcX3uO9motq3q6wxL/sheWKwNCpabs5N7blvh9f6XoqHJb7HGJ6Yc20UlP0e3bI9OBwRsq3+RKV3m0NZtETjqBYiH27mPSiDGXrtOL5GSuxwrnx4f2g5RVDzzVrigweKYwJIBFsq2yV7rWTZSnLwrdV+JiIKwAD4AVX8Y/n30qVGzZSFDbQQWT2i2U1Bk3RiFV/xP3hyMCABU5npc7uJNZ9REOODoHxMfoVyupW2Zq9e/eG1kY4PP6MhTk2L/WDTJVxrkSAAxkWVpyUqrLEjnUFxBAjEEhCsyhLaV4Iwq+6ofBvVd1ztlGxBWyKMGRTKGxYde+dZFLeuZHwmP4NFRBiDo6eXxScfKGDsHmHAE6HEPOiVo9cfeKKouihdSU5GKZ9I0ahYMXY4NROEsPXfPDN4PDhICTuuao2NaU9LPcdK/vEvOQlnWj9PBGFVxv490AQfLsA8gB8lCRpfv/kgM4LMBw3Jrwv+LCm73mr7CtLQKHEARINE5Ym128698jSNt4rfAz3+aYKwEDZcLKb1c88AWZ1Hx+CIDyrTW553OmL2q+e+bQmolBEaqoXgq4ykAPmF3wJy+cFgliDN25YuHNL0xZnK/XPJogsJRraaYsT2qsypU2zSrvMeYXIi5wEeWRledbPdWI4QSqiCcj+CMCldhI2b9te4JpI9PrIf2OKV98A3VtrhT8cV205kvhNgyu6P+OHwxm4/U607tTz/dx5sx9pmwbPLax4rtISs8odoCgWtBBH6xueH9zUpTD/LtutUGPZYvLlzxWxd3XUG0b1+yPB0X7sY2t/Tz5WF79H71dmIAiq+JQIeGrcNXV8YPRUmIT28JG+37IC8OCJ60qi99Qr9zR6o3sxsETltAflpbT0+ObF7LP4PTZoAyGJWdKsXW/1UwK8n6NoL+qu1o8/OifjEwzzd7UXt9V13FUm3NvkUmfhUyYPTpuwSg/PuNsy4oWhXc23SudPt0A4og8nddM/lOQs6ChuPSuhmKCStu5P68C/lm6+/93qx8/pVetsfjjxgNEUkX6UKm19/cicjE/D8fynn8d+clS7u5Tc2exWQ9IT8hMCMYqhWn99IKN55O0Ij/m4rRXAMV74WY3shEmc0qeLr6IwLymUIem7pHxIlT76K5NfjG9QQHg+SpZdXnRuQcY8IBLRbXH4bqd/e2exfO2ZmK+bXDF5kLWGmadQgsh4rn9K64PbbiFx257WX1JAeyT3r6gcXNyo+tLslSqxp8AuMFXRvKYUJU/DrrE9/F/9vvNQuXTeAXFRnT1+SBDuH2DToziRoeaRNHf+2gmda/8KXmyn/6P26Mqq3icuy4uw8AQDVlhAog7Cpk9K5zdMgwTK3yZ8MRjG0XPoDQ2uuCE4B4iP1GrKdLFrB8ujaydk/yXhseD/kQLuX1aSc6whqsjolauweyQpnMFtLlr41KlJBDHqbxOeLV5Pps9TQao95nE/LHuCR6NYobU1N6Zp5J6pPW+aZf6z2f3LW+DZj86m7a6J2av3qFNwBpeA7G9nafOPS4e4RrbP4/0ZEzd7j8PrHsSF9ystcS96fXA5C0kYyEWY+nc0j/h6auqRm429lXe35QU4hBM3nem0/6L6W71XlcKC8AgMUZyw8ciQnsbRf6vwkPHKCVbOr7RqQsKzcB6B06MjW6Z/nBN+4pba6GHrDINn7aqM4vi7nf62FTD2k9PaPZWaosuOmHScCiPwnhfrTo9IaRn9/vAe1yUxb4eZcFhwG7zeb9W8Wu+Im+uFUyK+jtdQLm9PrW7skflZ+zFswbqzCXvOCQ8fuSA58PlxyXfPbS/WhOO4lc+3pYDCncdVh2uURU0eCISw/4UsbxxtqBiWaR75wbN3RbysvBUmIsHcs7hybLU5erEbTog4LyEV+Pxd1Kbnfno9+ysO3u2T9jay0Zk2uKlp8sQMOFgeWxSeaebgbtbfsgJ27y4WbyuJ33rFHTeQwYYIrLBW0FqbpbnyyOqnu9VHIoIjw8LdVZp/bWlJWrn3N1kkmEjPpn98XFVrlL4J0WQoghALvMFOIuOUQ3PSt4AursUUGpn3VxnSVREwEUzQiS45tYPW7Fdu2lRfH8o0R8Ld/tktGUF8lJ1yPHNLgyN2FOQKQSwh7HlzS/9E45AvpuaUtEeKv+M6nhHb0he0OqOe9gZ4ciEZbO4gsa48yaatipT3C8cxcm1d/321yqMOjwBRNA911eoXnHw9qTBceA5+6Mpz3U5dUf/Y4lZGs1CgQUJInBLVsr1igXPsrdQs/ekKwC5o5snMDy87Y0eFgg8QHm57Wwd0Mjx2I+FZtoCfvyV9bS0kV1vc0liLTyJqdkcll1vi3u+Kat/E+5sTIFLPoCDcTQRCSx8u9ZDLze+EDh2KnG6HCegeZx2hoKxGuCKFO0svqnfGPNljgfh97EEi4Q9/dlNGAAEvZ9d9b9fZNGP84IIYCPEVArM5S9008vMXuxwPR8R9Zncifua8ZSsaHNHjPF64GYaUGh9u8XggkBvKaC7YtHN7Lbow+2ZKeCDRWioj3aUERHp+yCfUOtRPdzmU8B7GzdEJ77+fnvFLd23TM2qhHXLGJPJBTr/Kop2Ug6oXYRnCYdt/vuFLzGB3/oWZF+zaGV58sAQXpOY7HV3izP88+Gru0faI8HdMrHfFhYWXnJopPkhi4oSkiu+yZimb1op4LgjfCOTx8lGNUbW436LqKUAj4hZ8flgvV5dY51QVaXbg4zS+Yq9zxE/BuHHVWiTaB1/tsbdXrGWsgvJcpeNjUb01dlZf8sJMoBNxDMZzQwX0WVj97EWTcj5MIty84EoPj7d3gmns0VlZeyMxgJ91J2qnnzdHv4ZZgHAN6oqc7lS15emSwuTJKWrLNKkggFc0sntJVG5QL++7qPyZG+H6fkbmkXSlYQzgwBYXuUCg8xbNaz1zamdEUhy2Dz+8krYjTdb6rESAlx4PxvBQpUE5/64FteMjjcG0Iyqg/7Lqh6rNUHzgp0T4EjIKrkmT5PoJ37+S8WUkhjHyfotrJtWZ1e84A3hSQXjKw+SodZN+m5fxLWauZH7G+iy1fo6EhNw+VoJfyK8yxq67d1nNDVPnx+fmfNVDY5kso3GGFWwBZIdrLJq3oWQOZ40xoevaycL0LRmqlulRAhw1ssjiF4iqrKq3ByyvGnwdMDy4TgEvbf8tpkYvetfmF8KtDQO1NT6UqTTOOP1GxmeREOBndy0sf+ycUbXSEYBMJPAlIT1shtIw7djcnK3cGOCW+S2YvjRJoltCg03AdT9mKF05o1dsGvRO5RAOrn0Prm9jR4l+hojvB71BwtQv4J02aFffvbgmYooej/+dzVqXomidJ+RfvT22+oXyC83i96b/UB66JA2ncZ0CjtSoJ5kC2iSWDUBZICQk5aZ3TsxPWxM+CO7pqKc+M8p2NzWJh35wIb/aFL3J5hUJcP5PAppPUehe/3Ve2mosdPg47P7KFqbOTVXo19FwkYkVDFlccalOvW3gOyX9w2G5z1hVJQsyVqbLDW/iBClePjavlKw0KjcOW1H74JaSEslTn7EynEa7NgbonC7svDhZal7LF4CIjJ9nCmrSDp8UjuFguB7w/9EKP/tN9uGZxOM6nzwL7AYB9XVl7w9v6MPl5bB76/PWkhea3NJxdg+lFZFer8/PjzH7pBIsvAgS35nyliXF81Pmthf+DyoQI7B76WGFOZ/UW7VP+vC5Hk53GqFd36+j/uFdk7MjFlKxhwYJuh38ZHmlI3qqDxdlwkpT0C4nxWf07gBJKYQBXbTEuv5k6pyNXBHUyr01skUHJKd1PkUKRNJMAm08tTW/dkBeXt7VMhdgqs0KOHhR1t0VFHWCmg8C193GSNkN14QvBJc4/+3l5eb4lVfsiu5WP53Q4lQkm31iEB4quSCnD8t7dTGb8sbNhMeKSCXyvS/80zsuXtxchEth8FHa4JVFn2hQFBVAnVC4srjPuEZo7oLZMxLFLRsgNoLNwCKTVyxpccuTYIknXLLLc88bE9b3KF/yNmcfpuan2qKVvk9pKLGEemKe1S9OX1Iam83hxH0bBZAy+SgPC+leKIsVIadDJfYf4YCHRp0b2GBXvAQ2OVQSC7dOId+OWcHn80Sp4+i5BZem3ygDNAYuXfsuuTjugffKe2OcOGv7yn3ucSnS1oNYCQQkOfRubeLxxrivn1lflsLRDe9HQZFj7VunJ8dH2YvxsRiqAmAbgbGDchkCaofhlhFcn3L6fcvP9+HGxdG+/UJkhdwZH/l5IlJvlXTh3uG+jQLEAvpxJuCHvYQLnwOtqTHiFg642iAa4kQyGAC1uhBgsWBhcTVoqKSIB/7dx5CoKA+Uf33715aLSQeqlPtPGeI2nmlWHXxweU0PDPViXrbjiT6u0QnCll9wgTMDhVTNHmXa4XrNN7O3lN9xPSZ4cvg8A5PAh1om2HXYLMIf8IF7HtgUF1LwW6zUtUIoKe1upPnICDsU4ks/fUeMcGw43jYKsJig6gJWS2hWCdbHCKwhI4aXlDdIKaBKPkKDh0DYy/CU57N3XhdwTNtaHHeskvym0a3O8Xn8yM6oJFYPk84hKhyWbuid3jIyVqg/gw81LKyEyx5VzhcV8i9fjnC8PYwGCpkgocY0QeawhpnD1cRQO8LwFNyLaBIu1Pl4vYKKWKiVEUIxV1hrowB1tMAIM4rlRYEgT6Yz80UYFuiwGqmnAiqz4ROmivWNOyw8LpLig9/31WYVtU2DFcCp7ssyzQ6oHOnKQl0QH0JbLdFYnBkT+BEP51rR2N4tD3Rzj0wUm2uwEhAYxssu7Z1FJaodsyELzMHhftCRPJeE8lfj4kswHqE/LDbmCauAIvxIKQpcK4NpdAgpp5+5ejrkUf46k7NNLNNGAS0mx7sCkvIQyI/cQTq61SVMBZyhdlei73Mt33iFxTdcIDQPQjq8/HF5jIxvDXZSBT+A/Y85CbXPwAIX18buaPHFDsTl6zyeCMVDBndEtrVg44RsEwfH9Z88lVY3OEn/sJYyXWBDKwFXk3W49+sS9Y59+0okHBymcYfM9q6M74AFCXYAS435gT/ElyAVz1Dbq4P5Ws7AwBNlg/xqrCwBVOX4nc59HC7ct1FAgsTxs5CwuzFONyvhm82BkRzwWiic6BXveryDyFIthMtHgqYRSVMoWuiwZqssk/fPTDnAwe6Fo/DiXwWbr/ji7r96gqSRWmhsyE0yP/r+2B4XObj2/afPd63sEt86XEO2NjGQbwid7FzxD045rNyAC6k4+KNzcn7MijZP1QiddgElhOy4EOHirUSxoeLOjq6n1jzTx4hhQQ7CaEWjXEhC4IoyIbI50tXUGQ4P7kMrmXuAC52Tfhy/u8Gpvo8NMnyF0GsdnGS6+6vJqeUcTCFEU/vLZMOdfjqZ5vta4RZ47xeTu1dz70PF0vueWd/gjRkXgLoCXP0RTdv0PeP1D+2d0aWYg7tZP/yD8nuONWq/NbjgngFcLAn3DElRzR9XLtgC2ebCa9nm0SvKMhu8qofcDKmEypHqR1JMu6aHpeWGrS7J/bku8ajFR0l4An6go1C/ty73lRFcnIB5aKMA/KD/u7WPnmnUbnP4+VAuT6E7xK2nxvZ25xeO6KzH72/WcLDS5fCmVTW26Il+qN3FNYHRlNXSv5N9+JdTUg/fbGz7d/euqL731BXlV2afRIYvW4QQBWapW1afunvcdBwTtIdv/33OzssJm88Qe5scmq4suEg5GXD2iG8dfWhmWpu6ojZbACM5+vLl72JExu8EoDEEGV+w3j0/PSn5rmBNeXe8pNoT4r5P23o+LuPgp5trrdqJuKKEgeBDRdodaSrD47crPMb5E/y+AJY5HG8dXgKOxB5/EJWbYianH9j8yeQd19cac3xgHoe9f+7Oz06R3zW7rgoPle/+GKHtm4O9nmuz//GYiAJN2FDTYV8NvafJq82BuICHLTMYOnuC3PdZB6WjqKPQUfb0wI7enyqu8E9fppIuWqUPN1lF4y1+WWIQ/1Ai9JMZpydLY3ry2GvpX3PM3W6PhRm8/MLY002q9VYvHKFgO/Dhd0tqvv2yVuHZmBxl+freNOHF3DuD7I69LFVpILs22cknWqzipyxBmfhq1ppmEmlD2bBEe/7qKRlN7XmIqAAMNBwqQH6/GLsdApMuV3+EREJmB6rIoVyWIoI6iYjxeX0E3x3gxXiQnB/AggODLBgvjcBuz4ltffbwrKwv2hO83e9YCXmLa8aVGZWroa5QiC9hGIgCScwLnCfhl2p6IcWwThePAv8PvESBCw+AV4ByG4gwO9DGswM6Wf61dVLWuUi0b6gADDxxU0WnA7WyDxtdigfcQYj+gpAdgagvtG6gcAn8IAgNfxAd4ls2fCkaS+lLc1TGyXtmdfsZ4/i72r0rzt97vkW5yuBTZfhxegBCYMwLviwJBQDwH/51SSgiBNslFrhQrMi2a1CsefLHU2/8c5+bKgAzzxY/R/b74ZWRTXbpZIuP7g3uUeCDOt8QVfC9AnCFIgS/xiDdlYly76ZH+xjXv3pfL+vfJXg4HuyBvimOmqiz0mNsAToVzi2wymFSsDeHYA8fsUUQlMvFnpOJUtfKn+969us/M5h/qgCOAZYdJHjsow1dG6z0wA5R4leNlmC0Soq8VndglUjg++6FAcbfh/Xq5eLg/y/7NYcOSb8tTbzTTUhGyPi8FyzWAE+pFuh0ds+ijrTr8E7qn5XE86ewZv7b/quBP9HA/wDiQAMhUtPLsAAAAABJRU5ErkJggg==';
const FAVICON_DARK_B64 = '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';

function servePngB64(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Response(bytes, {
    status: 200,
    headers: { "Content-Type": "image/png", "Cache-Control": "public, max-age=604800" },
  });
}

export default {
  /**
   * @param {Request} request
   */
  async fetch(request) {
    const url = new URL(request.url);
    let path = url.pathname;

    // 0. Favicon
    if (request.method === "GET" && (path === "/favicon.png" || path === "/favicon-light.png" || path === "/favicon.ico")) {
      return servePngB64(FAVICON_LIGHT_B64);
    }
    if (request.method === "GET" && path === "/favicon-dark.png") {
      return servePngB64(FAVICON_DARK_B64);
    }

    // 1. MCP Hub Root
    if (request.method === 'GET' && (path === '/' || path === '')) {
      return new Response(renderHubHtml(), {
        status: 200,
        headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'public, max-age=300' },
      });
    }

    // 2. TrafficBot MCP Landing & Self-Service Binding Portal
    if (request.method === 'GET' && (path === '/traffic' || path === '/traffic/')) {
      return new Response(renderTrafficPortalHtml(), {
        status: 200,
        headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
      });
    }

    // 3. Namespace rewrite for /traffic/* -> TRAFFIC_UPSTREAM/*
    if (path.startsWith('/traffic/')) {
      path = path.slice('/traffic'.length);
    }

    // 4. Legacy same-window OAuth authorize page
    if (request.method === 'GET' && path === '/authorize') {
      return handleAuthorizePage(url);
    }

    // 5. OAuth well-known normalization
    if (path.startsWith('/.well-known/oauth-protected-resource')) {
      path = '/.well-known/oauth-protected-resource';
    } else if (path.startsWith('/.well-known/oauth-authorization-server')) {
      path = '/.well-known/oauth-authorization-server';
    }

    // 6. Proxy to Supabase Edge Function
    const upstreamUrl = TRAFFIC_UPSTREAM + path + url.search;
    const upstreamReq = new Request(upstreamUrl, {
      method: request.method,
      headers: request.headers,
      body: request.method === 'GET' || request.method === 'HEAD' ? undefined : request.body,
      redirect: 'manual',
    });

    const resp = await fetch(upstreamReq);
    return new Response(resp.body, {
      status: resp.status,
      statusText: resp.statusText,
      headers: resp.headers,
    });
  },
};

function renderHubHtml() {
  return `<!DOCTYPE html>
<html lang="zh-Hant">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>ixo.app MCP Hub</title>
<link rel="icon" type="image/png" href="/favicon-light.png" media="(prefers-color-scheme: light)">
<link rel="icon" type="image/png" href="/favicon-dark.png" media="(prefers-color-scheme: dark)">
<link rel="icon" type="image/png" href="/favicon.png">
<link rel="apple-touch-icon" href="/favicon.png">
<style>
  :root { --bg:#0b0f17; --card:#131a26; --border:#232e42; --text:#eef2f7; --muted:#94a3b8; --accent:#38bdf8; }
  * { box-sizing:border-box; }
  body { margin:0; font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif; background:var(--bg); color:var(--text); min-height:100vh; display:flex; align-items:center; justify-content:center; padding:24px; }
  .wrap { max-width:680px; width:100%; }
  h1 { font-size:28px; margin:0 0 8px; letter-spacing:-0.02em; }
  p.sub { color:var(--muted); margin:0 0 28px; font-size:15px; line-height:1.6; }
  .grid { display:grid; gap:16px; }
  .card { display:block; text-decoration:none; color:inherit; background:var(--card); border:1px solid var(--border); border-radius:14px; padding:20px 22px; transition:border-color .15s, transform .15s; }
  .card:hover { border-color:var(--accent); transform:translateY(-2px); }
  .card.disabled { opacity:.55; pointer-events:none; }
  .badge { display:inline-block; font-size:11px; font-weight:600; padding:3px 9px; border-radius:999px; background:rgba(56,189,248,.14); color:var(--accent); margin-bottom:10px; }
  .badge.soon { background:rgba(148,163,184,.14); color:var(--muted); }
  .card h2 { margin:0 0 6px; font-size:18px; }
  .card p { margin:0; color:var(--muted); font-size:14px; line-height:1.5; }
  footer { margin-top:28px; text-align:center; font-size:12px; color:var(--muted); }
  footer a { color:var(--accent); text-decoration:none; }
</style>
</head>
<body>
<div class="wrap">
  <h1>ixo.app MCP Gateway</h1>
  <p class="sub">專為 AI Agent（Muse、Claude、Cursor、Gemini）打造的 Model Context Protocol 服務入口。</p>
  <div class="grid">
    <a class="card" href="/traffic">
      <span class="badge">LIVE · MCP v2</span>
      <h2>🚗 ixo.app 停車場與交通查詢服務</h2>
      <p>ixo.app Traffic Connector：即時路外/路邊車位、充電樁、限高費率、YouBike 2.0、市區與國道即時路況。支援免註冊試用與 TDX 金鑰綁定。</p>
    </a>
  </div>
  <footer>Powered by <a href="https://ixo.app">ixo.app</a> · Cloudflare Workers + Supabase Edge</footer>
</div>
</body>
</html>`;
}

function renderTrafficPortalHtml() {
  return `<!DOCTYPE html>
<html lang="zh-Hant">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>ixo.app 停車場與交通查詢服務 — MCP</title>
<link rel="icon" type="image/png" href="/favicon-light.png" media="(prefers-color-scheme: light)">
<link rel="icon" type="image/png" href="/favicon-dark.png" media="(prefers-color-scheme: dark)">
<link rel="icon" type="image/png" href="/favicon.png">
<link rel="apple-touch-icon" href="/favicon.png">
<style>
  :root { --bg:#0b0f17; --card:#131a26; --card2:#0f1520; --border:#232e42; --text:#eef2f7; --muted:#94a3b8; --accent:#38bdf8; --ok:#22c55e; --err:#ef4444; }
  * { box-sizing:border-box; }
  body { margin:0; font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif; background:var(--bg); color:var(--text); line-height:1.6; padding:28px 16px 64px; }
  .wrap { max-width:820px; margin:0 auto; }
  .nav { font-size:13px; color:var(--muted); margin-bottom:20px; }
  .nav a { color:var(--accent); text-decoration:none; }
  h1 { font-size:26px; margin:0 0 10px; letter-spacing:-0.02em; }
  .lead { color:var(--muted); font-size:15px; margin:0 0 24px; }
  .card { background:var(--card); border:1px solid var(--border); border-radius:14px; padding:20px; margin-bottom:18px; }
  h2 { font-size:18px; margin:0 0 12px; }
  .endpoint-box { display:flex; flex-wrap:wrap; gap:10px; align-items:center; background:var(--card2); border:1px solid var(--border); border-radius:10px; padding:12px 14px; font-family:ui-monospace,SFMono-Regular,Menlo,monospace; font-size:13.5px; }
  .endpoint-box code { flex:1 1 240px; min-width:0; word-break:break-all; color:var(--accent); }
  button.btn { background:var(--accent); color:#07121e; border:none; border-radius:8px; padding:9px 14px; font-weight:600; font-size:13px; cursor:pointer; white-space:nowrap; }
  @media (max-width:600px) {
    .endpoint-box { flex-direction:column; align-items:stretch; }
    .endpoint-box code { flex:none; }
    button.btn { width:100%; text-align:center; }
  }
  button.btn:hover { opacity:.9; }
  button.btn:disabled { opacity:.5; cursor:not-allowed; }
  .tools { display:grid; grid-template-columns:repeat(auto-fit,minmax(230px,1fr)); gap:12px; margin-top:12px; }
  .tool { background:var(--card2); border:1px solid var(--border); border-radius:10px; padding:12px 14px; }
  .tool strong { color:var(--accent); font-family:ui-monospace,monospace; font-size:13px; }
  .tool p { margin:6px 0 0; font-size:13px; color:var(--muted); }
  label { display:block; font-size:13px; color:var(--muted); margin:12px 0 6px; }
  input { width:100%; background:var(--card2); border:1px solid var(--border); border-radius:8px; padding:10px 12px; color:var(--text); font-size:14px; }
  input:focus { outline:none; border-color:var(--accent); }
  .msg { margin-top:14px; padding:12px 14px; border-radius:10px; font-size:13.5px; display:none; }
  .msg.ok { display:block; background:rgba(34,197,94,.12); border:1px solid rgba(34,197,94,.35); color:#bbf7d0; }
  .msg.err { display:block; background:rgba(239,68,68,.12); border:1px solid rgba(239,68,68,.35); color:#fecaca; }
  pre { background:var(--card2); border:1px solid var(--border); border-radius:10px; padding:12px 14px; white-space:pre-wrap; word-break:break-word; overflow-x:auto; font-size:12.5px; color:#cbd5e1; }
  .note { font-size:13px; color:var(--muted); margin-top:8px; }
  a { color:var(--accent); }
</style>
</head>
<body>
<div class="wrap">
  <div class="nav"><a href="/">← ixo.app MCP Hub</a></div>
  <h1>🚗 ixo.app 停車場與交通查詢服務</h1>
  <p class="lead">ixo.app Traffic Connector：專為 AI Agent（Muse、Duet、Claude、Cursor、Gemini）設計的台灣即時停車與交通情報服務。資料來源為交通部 TDX 官方平台，支援 Google / Apple Maps 分享短網址與地標解析。</p>

  <div class="card">
    <h2>1. 免註冊直接試用（Zero-Auth Trial）</h2>
    <p style="margin:0 0 12px; font-size:14px; color:var(--muted);">在您的 AI Agent 中加入下方 Streamable HTTP MCP 端點即可立即開始查詢（免登入，單一來源 IP 每日提供 <strong>30 次</strong>免費試用額度，快取命中不扣次數）：</p>
    <div class="endpoint-box">
      <code id="mcpUrl">https://mcp.ixo.app/traffic/mcp</code>
      <button class="btn" onclick="copyText('https://mcp.ixo.app/traffic/mcp', this)">複製 URL</button>
    </div>
    <p class="note">支援任意地點名稱（如「台北體育館」）、座標 <code>lat,lon</code>、Google Maps 短網址 (<code>maps.app.goo.gl</code>) 與 Apple Maps 連結，預設搜尋方圓 1 公里。</p>
    <div style="margin-top:16px;">
      <p style="margin:0 0 8px; font-size:13.5px; color:var(--text);"><strong>一鍵複製給 AI Agent（如 Muse / Duet）的連線指令：</strong></p>
      <pre id="trialPrompt">請幫我連接公開的 Streamable HTTP MCP Server：https://mcp.ixo.app/traffic/mcp
先做連線測試並列出所有可用工具，確認可用後存成可重複使用的技能：
- Connector 名稱：Traffic by ixo.app
- 技能/服務名稱：ixo.app 停車場與交通查詢服務</pre>
      <button class="btn" onclick="copyText(document.getElementById('trialPrompt').textContent, this)">複製連線 Prompt</button>
    </div>
  </div>

  <div class="card">
    <h2>2. 提供的 AI Agent 工具（Tools）</h2>
    <div class="tools">
      <div class="tool"><strong>find_parking</strong><p>即時路外/路邊空位、充電樁、限高、費率、更新時間與多條件排序。</p></div>
      <div class="tool"><strong>check_parking_lot</strong><p>依場站名稱或 ID 精準查詢單一停車場即時餘位。</p></div>
      <div class="tool"><strong>find_bikeshare</strong><p>YouBike 2.0 即時可借車輛（含電輔車）與空柱數，方便停遠轉乘。</p></div>
      <div class="tool"><strong>query_traffic</strong><p>市區道路 VD 車速、壅塞狀態與 CMS 資訊看板訊息。</p></div>
      <div class="tool"><strong>query_freeway</strong><p>國道 1/3/5 號即時車速、壅塞路段與高公局事件公告。</p></div>
      <div class="tool"><strong>query_bus</strong><p>全台公車即時預估到站時間（依路線、站名或附近站牌）。</p></div>
    </div>
  </div>

  <div class="card">
    <h2>3. 綁定自己的 TDX Key（解鎖無限使用）</h2>
    <p style="margin:0 0 8px; font-size:14px; color:var(--muted);">前往 <a href="https://tdx.transportdata.tw/" target="_blank" rel="noopener">TDX 運輸資料流通服務平台</a> 免費註冊基礎會員並建立 API 金鑰，在下方貼上後即可取得專屬 <code>Bearer Token</code>，不限次數查詢：</p>
    <form id="bindForm">
      <label for="cid">TDX Client ID</label>
      <input id="cid" required placeholder="例如：yourname-xxxxxxxx-xxxx-xxxx">
      <label for="csec">TDX Client Secret</label>
      <input id="csec" type="password" required placeholder="貼上您的 Client Secret">
      <label for="lbl">裝置備註（選填）</label>
      <input id="lbl" placeholder="例如：Muse iPhone / Claude Desktop">
      <div style="margin-top:16px;">
        <button class="btn" id="submitBtn" type="submit">驗證並產生專屬 Token</button>
      </div>
    </form>
    <div id="resultMsg" class="msg"></div>
    <div id="tokenOutput" style="display:none; margin-top:14px;">
      <p style="margin:0 0 8px; font-size:13.5px;"><strong>您的專屬 Token（若在 Muse / Duet 等介面獨立欄位輸入 Token，請僅貼上這段，勿加 Bearer）：</strong></p>
      <div class="endpoint-box" style="margin-bottom:14px;">
        <code id="rawToken"></code>
        <button class="btn" onclick="copyText(document.getElementById('rawToken').textContent, this)">複製 Token</button>
      </div>
      <p style="margin:0 0 8px; font-size:13.5px;"><strong>給 Muse / Duet 等對話式 AI Agent 的連線指令（含專屬 Token）：</strong></p>
      <pre id="personalPrompt"></pre>
      <button class="btn" onclick="copyText(document.getElementById('personalPrompt').textContent, this)">複製專屬 Prompt</button>
      <p style="margin:16px 0 8px; font-size:13.5px;"><strong>或加入 MCP Client 設定檔（JSON）：</strong></p>
      <pre id="configJson"></pre>
      <button class="btn" onclick="copyText(document.getElementById('configJson').textContent, this)">複製設定 JSON</button>
    </div>
  </div>
</div>

<script>
function copyText(text, btn) {
  navigator.clipboard.writeText(text).then(() => {
    const old = btn.textContent;
    btn.textContent = '已複製 ✓';
    setTimeout(() => { btn.textContent = old; }, 1600);
  });
}

document.getElementById('bindForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const btn = document.getElementById('submitBtn');
  const msg = document.getElementById('resultMsg');
  const out = document.getElementById('tokenOutput');
  btn.disabled = true;
  btn.textContent = '驗證 TDX 金鑰中...';
  msg.className = 'msg';
  out.style.display = 'none';

  try {
    const res = await fetch('/traffic/api/bind-tdx', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: document.getElementById('cid').value.trim(),
        client_secret: document.getElementById('csec').value.trim(),
        label: document.getElementById('lbl').value.trim()
      })
    });
    const data = await res.json();
    if (!res.ok || !data.ok) {
      msg.className = 'msg err';
      msg.textContent = '❌ ' + (data.error || '驗證失敗');
    } else {
      msg.className = 'msg ok';
      msg.textContent = '✅ 驗證成功！已為您核發專屬 Bearer Token（請妥善保存，不會再次顯示）。';
      const snippet = {
        mcpServers: {
          trafficbot: {
            url: data.mcp_url,
            headers: {
              Authorization: data.auth_header
            }
          }
        }
      };
      const promptText =
        '請幫我連接外部的 Streamable HTTP MCP Server，先做連線測試並列出所有可用工具後存成可重複使用的技能：\\n' +
        '- Connector 名稱：Traffic by ixo.app\\n' +
        '- 技能/服務名稱：ixo.app 停車場與交通查詢服務\\n' +
        '- MCP URL: ' + data.mcp_url + '\\n' +
        '- Bearer Token (若系統會自動加 Bearer 前綴，請僅填 Token 本身): ' + data.token;
      document.getElementById('rawToken').textContent = data.token;
      document.getElementById('personalPrompt').textContent = promptText;
      document.getElementById('configJson').textContent = JSON.stringify(snippet, null, 2);
      out.style.display = 'block';
    }
  } catch (err) {
    msg.className = 'msg err';
    msg.textContent = '❌ 連線失敗，請稍後再試';
  } finally {
    btn.disabled = false;
    btn.textContent = '驗證並產生專屬 Token';
  }
});
</script>
</body>
</html>`;
}

/**
 * Legacy same-window OAuth authorize page (kept for backward compatibility).
 * @param {URL} url
 */
async function handleAuthorizePage(url) {
  const createUrl = TRAFFIC_UPSTREAM + '/authorize/create' + url.search;
  let data;
  try {
    const resp = await fetch(createUrl, { method: 'GET' });
    data = await resp.json();
  } catch (err) {
    return new Response('Upstream error creating authorization session: ' + String(err), {
      status: 502,
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
    });
  }

  if (!data || data.error) {
    return new Response(
      'Authorization error: ' + (data?.error_description || data?.error || 'unknown'),
      { status: 400, headers: { 'Content-Type': 'text/plain; charset=utf-8' } }
    );
  }

  const nonce = JSON.stringify(data.nonce);
  const telegramUrl = data.telegram_url;
  const pollUrl = JSON.stringify('/authorize/poll?nonce=' + encodeURIComponent(data.nonce));

  const html = `<!DOCTYPE html>
<html lang="zh-Hant">
<head>
<meta charset="utf-8">
<title>TrafficBot 授權綁定</title>
</head>
<body style="font-family:sans-serif;padding:24px;text-align:center;">
  <h2>TrafficBot 授權</h2>
  <p><a href="${telegramUrl}" target="_blank" rel="noopener">開啟 Telegram 綁定</a></p>
  <p id="status">等待綁定中…</p>
  <script>
    const pollUrl = ${pollUrl};
    async function tick() {
      try {
        const r = await fetch(pollUrl);
        const d = await r.json();
        if (d.status === 'ready' && d.redirect) { window.location.href = d.redirect; return; }
      } catch {}
      setTimeout(tick, 2000);
    }
    tick();
  </script>
</body>
</html>`;

  return new Response(html, {
    status: 200,
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}
